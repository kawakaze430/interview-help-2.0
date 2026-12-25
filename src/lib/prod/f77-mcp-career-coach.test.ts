import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { McpCareerCoachSessionRow } from "@/lib/prod/batch16-repositories";
import {
  ALLOWED_PERSONAL_SCOPES,
  buildMcpCoachManifest,
  F77_EVENT_TYPE,
  handleF77Create,
  handleF77Delete,
  handleF77Get,
  handleF77List,
  handleF77Patch,
  handleF77Stream,
} from "@/lib/prod/f77-mcp-career-coach";

const TEST_HMAC = new Uint8Array(32).fill(77);

function makeAuthDeps(
  role: "owner" | "admin" | "member" | "viewer" = "owner",
  tenantId = "tenant-a",
) {
  return {
    getSessionFn: async () => ({
      userId: "user-1",
      role: "user",
      email: "user@example.com",
      persistent: false,
      issuedAt: new Date("2026-12-18T00:00:00Z"),
      expiresAt: new Date("2026-12-25T00:00:00Z"),
    }),
    findApiKeyByHash: async () => null,
    findSessionMembership: async () => ({
      actorId: "user-1",
      tenantId,
      roles: [role],
      permissions: ["prod:read", "prod:write"],
      status: "active" as const,
    }),
    getBearerSigningKey: () => TEST_HMAC,
  };
}

function makeFakeRepo(): FeatureStateRepository<
  McpCareerCoachSessionRow,
  { readonly exposedToolsCount: number; readonly scopeVerified: boolean }
> {
  const store = new Map<string, McpCareerCoachSessionRow>();
  let seq = 1;
  return {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      for (const row of store.values()) {
        if (row.tenantId === tenantId && row.idempotencyKey === idempotencyKey) return row;
      }
      return null;
    },
    async findById(tenantId, id) {
      const row = store.get(id);
      if (!row || row.tenantId !== tenantId || row.deletedAt !== null) return null;
      return row;
    },
    async list(tenantId) {
      return [...store.values()].filter((r) => r.tenantId === tenantId && r.deletedAt === null);
    },
    async create(
      input: CreateStateInput & {
        readonly exposedToolsCount: number;
        readonly scopeVerified: boolean;
      },
    ) {
      const row: McpCareerCoachSessionRow = {
        id: `f77-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        exposedToolsCount: input.exposedToolsCount,
        scopeVerified: input.scopeVerified,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        deletedAt: null,
        createdAt: new Date("2026-12-18T00:00:00Z"),
        updatedAt: new Date("2026-12-18T00:00:00Z"),
      };
      store.set(row.id, row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & {
        readonly exposedToolsCount?: number;
        readonly scopeVerified?: boolean;
      },
    ) {
      const row = store.get(input.id);
      if (
        !row ||
        row.tenantId !== input.tenantId ||
        row.deletedAt !== null ||
        row.version !== input.expectedVersion
      ) {
        return null;
      }
      const next: McpCareerCoachSessionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        exposedToolsCount: input.exposedToolsCount ?? row.exposedToolsCount,
        scopeVerified: input.scopeVerified ?? row.scopeVerified,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: row.version + 1,
        updatedAt: new Date("2026-12-18T00:01:00Z"),
      };
      store.set(row.id, next);
      return next;
    },
    async softDelete(tenantId, id) {
      const row = store.get(id);
      if (!row || row.tenantId !== tenantId || row.deletedAt !== null) return false;
      store.set(id, { ...row, deletedAt: new Date(), status: "ARCHIVED" });
      return true;
    },
  };
}

function makeFakeLedger(): ProdUsageLedgerRepository & { readonly entries: number[] } {
  const entries: number[] = [];
  return {
    entries,
    async recordUsage(input) {
      entries.push(input.unitsConsumed);
    },
    async sumUsage() {
      return entries.reduce((a, b) => a + b, 0);
    },
  };
}

const VALID_PAYLOAD = {
  clientAgentName: "PersonalInterviewCoach/1.0",
  requestedScopes: [...ALLOWED_PERSONAL_SCOPES],
  simulateDegraded: false,
};

describe("R06-F77 MCP Personal Career-Coach Server", () => {
  it("builds a verified manifest of 6 personal-only read/drill MCP tools", () => {
    const manifest = buildMcpCoachManifest(VALID_PAYLOAD, false);
    expect(manifest.exposedToolsCount).toBe(6);
    expect(manifest.scopeVerified).toBe(true);
    expect(manifest.tools).toHaveLength(6);
    expect(manifest.tools.every((t) => t.crossUserAccess === false)).toBe(true);
    expect(manifest.sessionPolicySha256).toHaveLength(64);
  });

  it("enforces fail-closed auth 401/403 and rejects disallowed admin/cross-user scopes (Zod 400)", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF77List(
      new Request("https://app.test/api/v2/prod/mcp-career-coach"),
      {
        repo,
        usageLedger: makeFakeLedger(),
        authDeps: {
          getSessionFn: async () => null,
          findApiKeyByHash: async () => null,
          findSessionMembership: async () => null,
          getBearerSigningKey: () => TEST_HMAC,
        },
      },
    );
    expect(unauth.status).toBe(401);

    const forbidden = await handleF77Create(
      new Request("https://app.test/api/v2/prod/mcp-career-coach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const adminScopeRejected = await handleF77Create(
      new Request("https://app.test/api/v2/prod/mcp-career-coach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          requestedScopes: ["r06:dossier:read", "admin:tenants:read"],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(adminScopeRejected.status).toBe(400);

    const crossUserScopeRejected = await handleF77Create(
      new Request("https://app.test/api/v2/prod/mcp-career-coach", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          requestedScopes: ["r06:users:read_all"],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(crossUserScopeRejected.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, immutable ledger, IDOR 404, CloudEvents 1.0, and SSE", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF77Create(
      new Request("https://app.test/api/v2/prod/mcp-career-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f77" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      exposedToolsCount: number;
      scopeVerified: boolean;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.exposedToolsCount).toBe(6);
    expect(createdJson.scopeVerified).toBe(true);
    expect(createdJson.auditChecksum).toHaveLength(64);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F77_EVENT_TYPE);

    const replay = await handleF77Create(
      new Request("https://app.test/api/v2/prod/mcp-career-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f77" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF77Create(
      new Request("https://app.test/api/v2/prod/mcp-career-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f77" },
        body: JSON.stringify({ ...VALID_PAYLOAD, clientAgentName: "OtherAgent/2.0" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const patched = await handleF77Patch(
      new Request(`https://app.test/api/v2/prod/mcp-career-coach/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          expectedVersion: 1,
          status: "REVOKED",
          requestedScopes: ["r06:dossier:read", "r06:drills:run"],
        }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as {
      status: string;
      version: number;
      auditChecksum: string;
    };
    expect(patchedJson.status).toBe("REVOKED");
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const badVer = await handleF77Patch(
      new Request(`https://app.test/api/v2/prod/mcp-career-coach/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "ACTIVE" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF77Stream(
      new Request(`https://app.test/api/v2/prod/mcp-career-coach/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF77Get(
      new Request(`https://app.test/api/v2/prod/mcp-career-coach/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF77Delete(
      new Request(`https://app.test/api/v2/prod/mcp-career-coach/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF77Create(
      new Request("https://app.test/api/v2/prod/mcp-career-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f77" },
        body: JSON.stringify({ ...VALID_PAYLOAD, clientAgentName: "ResurrectAttempt/1.0" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF77Create(
      new Request("https://app.test/api/v2/prod/mcp-career-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF77Create(
      new Request("https://app.test/api/v2/prod/mcp-career-coach", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

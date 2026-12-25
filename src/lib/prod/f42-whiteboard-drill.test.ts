import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { WhiteboardDrillSessionRow } from "@/lib/prod/batch09-repositories";
import {
  type CreateWhiteboardDrillInput,
  evaluateWhiteboardArchitecture,
  F42_EVENT_TYPE,
  handleF42Create,
  handleF42Delete,
  handleF42Get,
  handleF42List,
  handleF42Patch,
  handleF42Stream,
} from "@/lib/prod/f42-whiteboard-drill";

const TEST_HMAC = new Uint8Array(32).fill(42);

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
  WhiteboardDrillSessionRow,
  { readonly templateSlug: string; readonly bottleneckCount: number }
> {
  const store = new Map<string, WhiteboardDrillSessionRow>();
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
      input: CreateStateInput & { readonly templateSlug: string; readonly bottleneckCount: number },
    ) {
      const row: WhiteboardDrillSessionRow = {
        id: `f42-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        templateSlug: input.templateSlug,
        bottleneckCount: input.bottleneckCount,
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
      input: UpdateStateInput & { readonly templateSlug?: string; readonly bottleneckCount?: number },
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
      const next: WhiteboardDrillSessionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        templateSlug: input.templateSlug ?? row.templateSlug,
        bottleneckCount: input.bottleneckCount ?? row.bottleneckCount,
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

const VALID_PAYLOAD: CreateWhiteboardDrillInput = {
  templateSlug: "url-shortener-v1",
  targetQps: 15_000,
  nodes: [
    { id: "svc-a", kind: "service", label: "Read Service", replicated: true },
    { id: "svc-b", kind: "service", label: "Write Service", replicated: true },
    { id: "pg-main", kind: "database", label: "Primary DB", replicated: false },
  ],
  edges: [
    { from: "svc-a", to: "pg-main", protocol: "sql" },
    { from: "svc-b", to: "pg-main", protocol: "sql" },
  ],
  simulateDegraded: false,
};

describe("R06-F42 Whiteboard Architecture Drill Studio", () => {
  it("detects SPOF, missing cache/queue, emits Socratic probes, SHA-256 digest, and meets < 2000ms SLA", () => {
    const res = evaluateWhiteboardArchitecture(VALID_PAYLOAD, false);
    expect(res.critiqueSlaMet).toBe(true);
    expect(res.diagramDigestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(res.bottleneckCount).toBe(3);
    expect(res.findings.map((f) => f.code)).toEqual(["SPOF", "MISSING_CACHE", "MISSING_QUEUE"]);
    expect(res.followUpProbes.length).toBeGreaterThanOrEqual(3);

    const deg = evaluateWhiteboardArchitecture(VALID_PAYLOAD, true);
    expect(deg.degradedFallbackUsed).toBe(true);
    expect(deg.degradedSlaMet).toBe(true);
    expect(deg.followUpProbes.length).toBe(1);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF42List(new Request("https://app.test/api/v2/prod/whiteboard-drill"), {
      repo,
      usageLedger: makeFakeLedger(),
      authDeps: {
        getSessionFn: async () => null,
        findApiKeyByHash: async () => null,
        findSessionMembership: async () => null,
        getBearerSigningKey: () => TEST_HMAC,
      },
    });
    expect(unauth.status).toBe(401);

    const forbidden = await handleF42Create(
      new Request("https://app.test/api/v2/prod/whiteboard-drill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("member"), hmacKey: TEST_HMAC },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF42Create(
      new Request("https://app.test/api/v2/prod/whiteboard-drill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          templateSlug: "bad-edge",
          nodes: [{ id: "svc-a", kind: "service", replicated: true }],
          edges: [{ from: "svc-a", to: "missing-db", protocol: "sql" }],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
    };

    const created = await handleF42Create(
      new Request("https://app.test/api/v2/prod/whiteboard-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f42" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F42_EVENT_TYPE);

    const replay = await handleF42Create(
      new Request("https://app.test/api/v2/prod/whiteboard-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f42" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF42Create(
      new Request("https://app.test/api/v2/prod/whiteboard-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f42" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetQps: 25_000 }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF42Patch(
      new Request(`https://app.test/api/v2/prod/whiteboard-drill/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "COMPLETED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF42Patch(
      new Request(`https://app.test/api/v2/prod/whiteboard-drill/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "COMPLETED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);

    const stream = await handleF42Stream(
      new Request(`https://app.test/api/v2/prod/whiteboard-drill/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF42Get(
      new Request(`https://app.test/api/v2/prod/whiteboard-drill/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF42Delete(
      new Request(`https://app.test/api/v2/prod/whiteboard-drill/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([3]);

    const resurrect = await handleF42Create(
      new Request("https://app.test/api/v2/prod/whiteboard-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f42" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetQps: 9000 }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded < 500ms fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF42Create(
      new Request("https://app.test/api/v2/prod/whiteboard-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      result: { degradedSlaMet: boolean };
    };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.result.degradedSlaMet).toBe(true);

    const limited = await handleF42Create(
      new Request("https://app.test/api/v2/prod/whiteboard-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

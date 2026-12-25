import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { WebWorkspaceSessionRow } from "@/lib/prod/batch08-repositories";
import {
  evaluateWebSession,
  F38_CONTRACT_ID,
  F38_EVENT_TYPE,
  handleF38Create,
  handleF38Delete,
  handleF38Get,
  handleF38List,
  handleF38Patch,
  handleF38Stream,
  STANDALONE_ROUTES,
} from "@/lib/prod/f38-standalone-web";

const TEST_HMAC = new Uint8Array(32).fill(38);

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
  WebWorkspaceSessionRow,
  { readonly workspaceSlug: string; readonly activeRoute: string }
> {
  const store = new Map<string, WebWorkspaceSessionRow>();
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
      input: CreateStateInput & { readonly workspaceSlug: string; readonly activeRoute: string },
    ) {
      const row: WebWorkspaceSessionRow = {
        id: `f38-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        workspaceSlug: input.workspaceSlug,
        activeRoute: input.activeRoute,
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
      input: UpdateStateInput & { readonly workspaceSlug?: string; readonly activeRoute?: string },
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
      const next: WebWorkspaceSessionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        workspaceSlug: input.workspaceSlug ?? row.workspaceSlug,
        activeRoute: input.activeRoute ?? row.activeRoute,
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
  workspaceSlug: "primary-web-shell",
  activeRoute: "/dossiers" as const,
  enabledRoutes: [...STANDALONE_ROUTES],
  coreWebVitals: { lcpMs: 920, cls: 0.02, inpMs: 55 },
  wcag22AaCompliant: true,
  standaloneMode: true,
  siblingDependencies: [],
  simulateDegraded: false,
};

describe("R06-F38 Standalone Web Application (COL-21)", () => {
  it("evaluates route bootstrap, CWV/WCAG budgets, standalone zero-sibling independence, and SHA-256 manifest digest", () => {
    const evalNormal = evaluateWebSession("tenant-a", VALID_PAYLOAD, false);
    expect(evalNormal.contractId).toBe(F38_CONTRACT_ID);
    expect(evalNormal.bootstrappedRoutes).toHaveLength(5);
    expect(evalNormal.cwvBudget.allBudgetsMet).toBe(true);
    expect(evalNormal.cwvBudget.lcpBudgetMet).toBe(true);
    expect(evalNormal.cwvBudget.clsBudgetMet).toBe(true);
    expect(evalNormal.cwvBudget.inpBudgetMet).toBe(true);
    expect(evalNormal.wcag22AaCompliant).toBe(true);
    expect(evalNormal.standaloneMode).toBe(true);
    expect(evalNormal.siblingDependencyCount).toBe(0);
    expect(evalNormal.degradedSlaMet).toBe(true);
    expect(evalNormal.manifestDigestSha256).toMatch(/^[a-f0-9]{64}$/);

    const evalOverBudget = evaluateWebSession(
      "tenant-a",
      {
        ...VALID_PAYLOAD,
        coreWebVitals: { lcpMs: 1500, cls: 0.12, inpMs: 140 },
        wcag22AaCompliant: false,
      },
      false,
    );
    expect(evalOverBudget.cwvBudget.allBudgetsMet).toBe(false);
    expect(evalOverBudget.cwvBudget.lcpBudgetMet).toBe(false);
    expect(evalOverBudget.cwvBudget.clsBudgetMet).toBe(false);
    expect(evalOverBudget.cwvBudget.inpBudgetMet).toBe(false);
    expect(evalOverBudget.wcag22AaCompliant).toBe(false);

    const evalDegraded = evaluateWebSession("tenant-a", VALID_PAYLOAD, true);
    expect(evalDegraded.bootstrappedRoutes).toEqual(["/dossiers"]);
    expect(evalDegraded.degradedFallbackUsed).toBe(true);
    expect(evalDegraded.degradedSlaMet).toBe(true);
    expect(evalDegraded.manifestDigestSha256).not.toBe(evalNormal.manifestDigestSha256);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF38List(new Request("https://app.test/api/v2/prod/standalone-web"), {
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

    const forbidden = await handleF38Create(
      new Request("https://app.test/api/v2/prod/standalone-web", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("member") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF38Create(
      new Request("https://app.test/api/v2/prod/standalone-web", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ workspaceSlug: "BAD SLUG", activeRoute: "/invalid-route" }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, CloudEvents 1.0, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
    };

    const created = await handleF38Create(
      new Request("https://app.test/api/v2/prod/standalone-web", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f38" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      version: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F38_EVENT_TYPE);

    const replay = await handleF38Create(
      new Request("https://app.test/api/v2/prod/standalone-web", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f38" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF38Create(
      new Request("https://app.test/api/v2/prod/standalone-web", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f38" },
        body: JSON.stringify({ ...VALID_PAYLOAD, activeRoute: "/star-bank" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const patched = await handleF38Patch(
      new Request(`https://app.test/api/v2/prod/standalone-web/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, activeRoute: "/practice", status: "ACTIVE" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; activeRoute: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.activeRoute).toBe("/practice");

    const badVer = await handleF38Patch(
      new Request(`https://app.test/api/v2/prod/standalone-web/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "SUSPENDED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF38Stream(
      new Request(`https://app.test/api/v2/prod/standalone-web/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF38Get(
      new Request(`https://app.test/api/v2/prod/standalone-web/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF38Delete(
      new Request(`https://app.test/api/v2/prod/standalone-web/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([5]);

    const resurrect = await handleF38Create(
      new Request("https://app.test/api/v2/prod/standalone-web", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f38" },
        body: JSON.stringify({ ...VALID_PAYLOAD, activeRoute: "/cohorts" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded shell < 500ms fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF38Create(
      new Request("https://app.test/api/v2/prod/standalone-web", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f38-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      latencyMs: number;
    };
    expect(json.status).toBe("DEGRADED_SHELL");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF38Create(
      new Request("https://app.test/api/v2/prod/standalone-web", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f38-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

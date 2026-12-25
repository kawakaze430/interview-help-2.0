import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { PerfBenchmarkRunRow } from "@/lib/prod/batch05-repositories";
import {
  evaluateEdgeCachingBenchmark,
  handleF21Create,
  handleF21Delete,
  handleF21Get,
  handleF21List,
  handleF21Patch,
  handleF21Stream,
} from "@/lib/prod/f21-edge-caching";

const TEST_HMAC = new Uint8Array(32).fill(21);

function makeAuthDeps(role: "owner" | "admin" | "member" | "viewer" = "owner", tenantId = "tenant-a") {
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
  PerfBenchmarkRunRow,
  { readonly cacheNamespace: string; readonly latencyReductionPct: number }
> {
  const store = new Map<string, PerfBenchmarkRunRow>();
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
        readonly cacheNamespace: string;
        readonly latencyReductionPct: number;
      },
    ) {
      const row: PerfBenchmarkRunRow = {
        id: `f21-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        cacheNamespace: input.cacheNamespace,
        latencyReductionPct: input.latencyReductionPct,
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
        readonly cacheNamespace?: string;
        readonly latencyReductionPct?: number;
      },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: PerfBenchmarkRunRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        cacheNamespace: input.cacheNamespace ?? row.cacheNamespace,
        latencyReductionPct: input.latencyReductionPct ?? row.latencyReductionPct,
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
  cacheNamespace: "dossier-edge-v1",
  routePattern: "/api/v2/prod/resume-tailoring",
  baselineP95Ms: 250,
  optimizedP95Ms: 110,
  concurrentRequests: 200,
  uniqueCacheKeys: 20,
  ttlSeconds: 120,
  staleWhileRevalidateSeconds: 60,
  simulateDegraded: false,
};

describe("R06-F21 Edge Caching, Streaming & Latency Optimization", () => {
  it("computes >= 40% latency reduction SLA and singleflight coalescing ratio", () => {
    const res = evaluateEdgeCachingBenchmark(VALID_PAYLOAD, false);
    expect(res.latencyReductionPct).toBe(56);
    expect(res.slaTargetMet).toBe(true);
    expect(res.singleflightCoalescedRequests).toBe(180);
    expect(res.coalescingRatioPct).toBe(90);
    expect(res.cacheControlDirective).toContain("s-maxage=120");
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF21List(new Request("https://app.test/api/v2/prod/edge-caching"), {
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

    const forbidden = await handleF21Create(
      new Request("https://app.test/api/v2/prod/edge-caching", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF21Create(
      new Request("https://app.test/api/v2/prod/edge-caching", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ cacheNamespace: "" }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency replay 201/200/409, optimistic lock 409, soft delete blocking resurrection 404, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF21Create(
      new Request("https://app.test/api/v2/prod/edge-caching", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f21" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as { id: string; event: { specversion: string } };
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF21Create(
      new Request("https://app.test/api/v2/prod/edge-caching", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f21" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF21Create(
      new Request("https://app.test/api/v2/prod/edge-caching", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f21" },
        body: JSON.stringify({ ...VALID_PAYLOAD, cacheNamespace: "other-ns" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF21Patch(
      new Request(`https://app.test/api/v2/prod/edge-caching/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF21Stream(
      new Request(`https://app.test/api/v2/prod/edge-caching/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF21Get(
      new Request(`https://app.test/api/v2/prod/edge-caching/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF21Delete(
      new Request(`https://app.test/api/v2/prod/edge-caching/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries.length).toBe(1);

    const resurrect = await handleF21Create(
      new Request("https://app.test/api/v2/prod/edge-caching", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f21" },
        body: JSON.stringify({ ...VALID_PAYLOAD, cacheNamespace: "mutated" }),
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

    const first = await handleF21Create(
      new Request("https://app.test/api/v2/prod/edge-caching", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_COMPLETED");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF21Create(
      new Request("https://app.test/api/v2/prod/edge-caching", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

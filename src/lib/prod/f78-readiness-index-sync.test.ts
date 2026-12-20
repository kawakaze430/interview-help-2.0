import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { ReadinessIndexSyncRow } from "@/lib/prod/batch16-repositories";
import {
  computeReadinessIndexSync,
  F78_EVENT_TYPE,
  handleF78Create,
  handleF78Delete,
  handleF78Get,
  handleF78List,
  handleF78Patch,
  handleF78Stream,
} from "@/lib/prod/f78-readiness-index-sync";

const TEST_HMAC = new Uint8Array(32).fill(78);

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
  ReadinessIndexSyncRow,
  {
    readonly readinessIndexScore: number;
    readonly optInSyncEnabled: boolean;
    readonly employerLeakZero: boolean;
  }
> {
  const store = new Map<string, ReadinessIndexSyncRow>();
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
        readonly readinessIndexScore: number;
        readonly optInSyncEnabled: boolean;
        readonly employerLeakZero: boolean;
      },
    ) {
      const row: ReadinessIndexSyncRow = {
        id: `f78-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        readinessIndexScore: input.readinessIndexScore,
        optInSyncEnabled: input.optInSyncEnabled,
        employerLeakZero: input.employerLeakZero,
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
        readonly readinessIndexScore?: number;
        readonly optInSyncEnabled?: boolean;
        readonly employerLeakZero?: boolean;
      },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: ReadinessIndexSyncRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        readinessIndexScore: input.readinessIndexScore ?? row.readinessIndexScore,
        optInSyncEnabled: input.optInSyncEnabled ?? row.optInSyncEnabled,
        employerLeakZero: input.employerLeakZero ?? row.employerLeakZero,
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
  milestones: [
    {
      domain: "System Design",
      scorePct: 68,
      weight: 1,
      recordedAtIso: "2026-10-01T10:00:00Z",
    },
    {
      domain: "Algorithms",
      scorePct: 80,
      weight: 2,
      recordedAtIso: "2026-11-01T10:00:00Z",
    },
    {
      domain: "Behavioral Leadership",
      scorePct: 90,
      weight: 1,
      recordedAtIso: "2026-12-01T10:00:00Z",
    },
  ],
  optInP7Sync: true,
  allowEmployerAccess: false as const,
  simulateDegraded: false,
};

describe("R06-F78 Longitudinal Readiness Index & P7 Sync", () => {
  it("computes weighted readiness score, improving trend slope, anonymized badges, and zero employer leak", () => {
    const res = computeReadinessIndexSync(VALID_PAYLOAD.milestones, true, false);
    expect(res.readinessIndexScore).toBe(79.5);
    expect(res.milestoneCount).toBe(3);
    expect(res.trendSlopePerMilestone).toBe(11);
    expect(res.trendDirection).toBe("IMPROVING");
    expect(res.optInSyncEnabled).toBe(true);
    expect(res.employerLeakZero).toBe(true);
    expect(res.employerVisibleFields).toEqual([]);
    expect(res.p7SyncDigestSha256).toHaveLength(64);
    expect(res.anonymizedBadges).toEqual([
      { domain: "System Design", scoreBand: "DEVELOPING", recordedMonth: "2026-10" },
      { domain: "Algorithms", scoreBand: "PROFICIENT", recordedMonth: "2026-11" },
      { domain: "Behavioral Leadership", scoreBand: "MASTERED", recordedMonth: "2026-12" },
    ]);

    const optedOut = computeReadinessIndexSync(VALID_PAYLOAD.milestones, false, false);
    expect(optedOut.optInSyncEnabled).toBe(false);
    expect(optedOut.p7SyncDigestSha256).toBeNull();
  });

  it("enforces fail-closed auth 401/403 and rejects allowEmployerAccess: true (Zod 400)", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF78List(
      new Request("https://app.test/api/v2/prod/readiness-index-sync"),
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

    const forbidden = await handleF78Create(
      new Request("https://app.test/api/v2/prod/readiness-index-sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const leakRejected = await handleF78Create(
      new Request("https://app.test/api/v2/prod/readiness-index-sync", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, allowEmployerAccess: true }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(leakRejected.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF78Create(
      new Request("https://app.test/api/v2/prod/readiness-index-sync", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f78" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      readinessIndexScore: number;
      optInSyncEnabled: boolean;
      employerLeakZero: boolean;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("SYNCED");
    expect(createdJson.readinessIndexScore).toBe(79.5);
    expect(createdJson.optInSyncEnabled).toBe(true);
    expect(createdJson.employerLeakZero).toBe(true);
    expect(createdJson.auditChecksum).toHaveLength(64);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F78_EVENT_TYPE);

    const replay = await handleF78Create(
      new Request("https://app.test/api/v2/prod/readiness-index-sync", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f78" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF78Create(
      new Request("https://app.test/api/v2/prod/readiness-index-sync", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f78" },
        body: JSON.stringify({ ...VALID_PAYLOAD, optInP7Sync: false }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const patched = await handleF78Patch(
      new Request(`https://app.test/api/v2/prod/readiness-index-sync/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, optInP7Sync: false }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as {
      status: string;
      optInSyncEnabled: boolean;
      employerLeakZero: boolean;
      version: number;
      result: { p7SyncDigestSha256: string | null };
    };
    expect(patchedJson.status).toBe("OPTED_OUT");
    expect(patchedJson.optInSyncEnabled).toBe(false);
    expect(patchedJson.employerLeakZero).toBe(true);
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.result.p7SyncDigestSha256).toBeNull();

    const badVer = await handleF78Patch(
      new Request(`https://app.test/api/v2/prod/readiness-index-sync/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, optInP7Sync: true }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF78Stream(
      new Request(`https://app.test/api/v2/prod/readiness-index-sync/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF78Get(
      new Request(`https://app.test/api/v2/prod/readiness-index-sync/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF78Delete(
      new Request(`https://app.test/api/v2/prod/readiness-index-sync/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF78Create(
      new Request("https://app.test/api/v2/prod/readiness-index-sync", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f78" },
        body: JSON.stringify({ ...VALID_PAYLOAD, optInP7Sync: false }),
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

    const first = await handleF78Create(
      new Request("https://app.test/api/v2/prod/readiness-index-sync", {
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

    const limited = await handleF78Create(
      new Request("https://app.test/api/v2/prod/readiness-index-sync", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

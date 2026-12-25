import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { OfflineCommuteDrillRow } from "@/lib/prod/batch13-repositories";
import {
  computeSyncChecksumSha256,
  F61_EVENT_TYPE,
  handleF61Create,
  handleF61Delete,
  handleF61Get,
  handleF61List,
  handleF61Patch,
  handleF61Stream,
  type OfflineCommuteDrillResult,
  scoreOfflineCommuteDrill,
} from "@/lib/prod/f61-offline-commute-drills";

const TEST_HMAC = new Uint8Array(32).fill(61);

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
  OfflineCommuteDrillRow,
  { readonly durationMin: number; readonly queuedPromptsCount: number }
> {
  const store = new Map<string, OfflineCommuteDrillRow>();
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
        readonly durationMin: number;
        readonly queuedPromptsCount: number;
      },
    ) {
      const row: OfflineCommuteDrillRow = {
        id: `f61-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        durationMin: input.durationMin,
        queuedPromptsCount: input.queuedPromptsCount,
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
        readonly durationMin?: number;
        readonly queuedPromptsCount?: number;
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
      const next: OfflineCommuteDrillRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        durationMin: input.durationMin ?? row.durationMin,
        queuedPromptsCount: input.queuedPromptsCount ?? row.queuedPromptsCount,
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
  track: "Staff Systems & Distributed Architecture",
  durationMin: 30,
  prompts: [
    {
      promptId: "q-1",
      question: "Describe how you reduced tail latency in a high-throughput checkout service",
      transcriptAnswer:
        "I led a connection pool redesign and automated query batching for our checkout service, which reduced tail latency by 42% and kept p99 under 180ms during peak throughput.",
    },
    {
      promptId: "q-2",
      question: "How do you handle idempotency and offline sync conflicts in distributed queues?",
      transcriptAnswer:
        "We designed deterministic idempotency keys with SHA-256 payload hashes and optimistic version locking so offline sync conflicts return explicit 409 responses without losing updates.",
    },
  ],
  simulateDegraded: false,
};

describe("R06-F61 Offline Air-Gapped Commute Audio Drills", () => {
  it("builds deterministic 30-min offline queue with sync checksum and offline scoring", () => {
    const result = scoreOfflineCommuteDrill(VALID_PAYLOAD, false);
    const expectedChecksum = computeSyncChecksumSha256(VALID_PAYLOAD);

    expect(result.offlineCapable).toBe(true);
    expect(result.autoSyncReady).toBe(true);
    expect(result.durationMin).toBe(30);
    expect(result.queuedPromptsCount).toBe(2);
    expect(result.syncChecksumSha256).toBe(expectedChecksum);
    expect(result.syncChecksumSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(result.averageScore).toBeGreaterThanOrEqual(70);
    expect(result.promptScores).toHaveLength(2);
    expect(result.degradedFallbackUsed).toBe(false);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF61List(
      new Request("https://app.test/api/v2/prod/offline-commute-drills"),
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

    const forbidden = await handleF61Create(
      new Request("https://app.test/api/v2/prod/offline-commute-drills", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF61Create(
      new Request("https://app.test/api/v2/prod/offline-commute-drills", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          track: "System Design",
          durationMin: 30,
          prompts: [
            { promptId: "dup", question: "First question?", transcriptAnswer: "First answer" },
            { promptId: "dup", question: "Second question?", transcriptAnswer: "Second answer" },
          ],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, CloudEvents 1.0, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF61Create(
      new Request("https://app.test/api/v2/prod/offline-commute-drills", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f61" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      version: number;
      queuedPromptsCount: number;
      durationMin: number;
      result: OfflineCommuteDrillResult;
      event: { specversion: string; type: string };
    };
    expect(createdJson.queuedPromptsCount).toBe(2);
    expect(createdJson.durationMin).toBe(30);
    expect(createdJson.result.offlineCapable).toBe(true);
    expect(createdJson.result.autoSyncReady).toBe(true);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F61_EVENT_TYPE);

    const replay = await handleF61Create(
      new Request("https://app.test/api/v2/prod/offline-commute-drills", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f61" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF61Create(
      new Request("https://app.test/api/v2/prod/offline-commute-drills", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f61" },
        body: JSON.stringify({ ...VALID_PAYLOAD, durationMin: 45 }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF61Patch(
      new Request(`https://app.test/api/v2/prod/offline-commute-drills/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "SYNCED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF61Patch(
      new Request(`https://app.test/api/v2/prod/offline-commute-drills/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "SYNCED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { status: string; version: number };
    expect(patchedJson.status).toBe("SYNCED");
    expect(patchedJson.version).toBe(2);

    const stream = await handleF61Stream(
      new Request(`https://app.test/api/v2/prod/offline-commute-drills/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF61Get(
      new Request(`https://app.test/api/v2/prod/offline-commute-drills/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF61Delete(
      new Request(`https://app.test/api/v2/prod/offline-commute-drills/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF61Create(
      new Request("https://app.test/api/v2/prod/offline-commute-drills", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f61" },
        body: JSON.stringify({ ...VALID_PAYLOAD, track: "Resurrect attempt" }),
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

    const first = await handleF61Create(
      new Request("https://app.test/api/v2/prod/offline-commute-drills", {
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

    const limited = await handleF61Create(
      new Request("https://app.test/api/v2/prod/offline-commute-drills", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { MobileSyncCursorRow } from "@/lib/prod/batch07-repositories";
import {
  F34_DEGRADED_LATENCY_SLA_MS,
  F34_EVENT_TYPE,
  handleF34Create,
  handleF34Delete,
  handleF34Get,
  handleF34List,
  handleF34Patch,
  handleF34Stream,
  reconcileOfflinePwaSync,
  verifyPushNotificationDigest,
} from "@/lib/prod/f34-offline-pwa";

const TEST_HMAC = new Uint8Array(32).fill(34);
const TEST_PUSH_KEY = new Uint8Array(32).fill(43);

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
  MobileSyncCursorRow,
  { readonly deviceId: string; readonly pendingMutations: number }
> {
  const store = new Map<string, MobileSyncCursorRow>();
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
      input: CreateStateInput & { readonly deviceId: string; readonly pendingMutations: number },
    ) {
      const row: MobileSyncCursorRow = {
        id: `f34-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        deviceId: input.deviceId,
        pendingMutations: input.pendingMutations,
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
      input: UpdateStateInput & { readonly deviceId?: string; readonly pendingMutations?: number },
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
      const next: MobileSyncCursorRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        deviceId: input.deviceId ?? row.deviceId,
        pendingMutations: input.pendingMutations ?? row.pendingMutations,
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
  deviceId: "pwa-iphone-16-01",
  storageEngine: "indexeddb" as const,
  previousCursor: 10,
  mutations: [
    {
      mutationId: "mut-2",
      entity: "interview_note",
      operation: "upsert" as const,
      clientTimestampMs: 1766000002000,
    },
    {
      mutationId: "mut-1",
      entity: "interview_note",
      operation: "upsert" as const,
      clientTimestampMs: 1766000001000,
    },
    {
      mutationId: "mut-2",
      entity: "interview_note",
      operation: "upsert" as const,
      clientTimestampMs: 1766000002500,
    },
  ],
  pushSubscriptionEndpoint: "https://push.vitatalent.io/sub/abc123",
  pushTitle: "Interview brief synced",
  pushUrgency: "normal" as const,
  lighthousePwaScore: 98,
  simulateDegraded: false,
};

describe("R06-F34 Offline-First Responsive PWA & Push Alerts", () => {
  it("deduplicates mutations by mutationId, advances monotonic cursor, verifies push digest, and validates Lighthouse PWA >= 95 SLA", () => {
    const sync = reconcileOfflinePwaSync("tenant-a", VALID_PAYLOAD, false, TEST_PUSH_KEY);
    expect(sync.receivedMutationCount).toBe(3);
    expect(sync.acceptedMutationCount).toBe(2);
    expect(sync.deduplicatedCount).toBe(1);
    expect(sync.duplicateMutationIds).toEqual(["mut-2"]);
    expect(sync.nextCursor).toBe(12);
    expect(sync.pendingMutations).toBe(0);
    expect(sync.syncStateDigestSha256).toHaveLength(64);
    expect(sync.pushDispatched).toBe(true);
    expect(sync.lighthouseSlaMet).toBe(true);
    expect(sync.latencySlaMet).toBe(true);
    expect(sync.syncLatencyMs).toBeLessThan(F34_DEGRADED_LATENCY_SLA_MS);

    expect(
      verifyPushNotificationDigest(
        "tenant-a",
        VALID_PAYLOAD.deviceId,
        sync.nextCursor,
        VALID_PAYLOAD.pushTitle,
        VALID_PAYLOAD.pushUrgency,
        sync.pushNotificationDigestSha256,
        TEST_PUSH_KEY,
      ),
    ).toBe(true);
    expect(
      verifyPushNotificationDigest(
        "tenant-b",
        VALID_PAYLOAD.deviceId,
        sync.nextCursor,
        VALID_PAYLOAD.pushTitle,
        VALID_PAYLOAD.pushUrgency,
        sync.pushNotificationDigestSha256,
        TEST_PUSH_KEY,
      ),
    ).toBe(false);

    const lowLighthouse = reconcileOfflinePwaSync(
      "tenant-a",
      { ...VALID_PAYLOAD, lighthousePwaScore: 89 },
      false,
      TEST_PUSH_KEY,
    );
    expect(lowLighthouse.lighthouseSlaMet).toBe(false);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF34List(new Request("https://app.test/api/v2/prod/offline-pwa"), {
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

    const forbidden = await handleF34Create(
      new Request("https://app.test/api/v2/prod/offline-pwa", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      {
        repo,
        usageLedger: makeFakeLedger(),
        authDeps: makeAuthDeps("viewer"),
        pushKey: TEST_PUSH_KEY,
      },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF34Create(
      new Request("https://app.test/api/v2/prod/offline-pwa", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ deviceId: "", mutations: [] }),
      }),
      {
        repo,
        usageLedger: makeFakeLedger(),
        authDeps: makeAuthDeps("owner"),
        pushKey: TEST_PUSH_KEY,
      },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
      pushKey: TEST_PUSH_KEY,
    };

    const created = await handleF34Create(
      new Request("https://app.test/api/v2/prod/offline-pwa", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f34" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      version: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("SYNCED");
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F34_EVENT_TYPE);

    const replay = await handleF34Create(
      new Request("https://app.test/api/v2/prod/offline-pwa", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f34" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF34Create(
      new Request("https://app.test/api/v2/prod/offline-pwa", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f34" },
        body: JSON.stringify({ ...VALID_PAYLOAD, pushTitle: "Changed title" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF34Patch(
      new Request(`https://app.test/api/v2/prod/offline-pwa/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "FAILED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF34Patch(
      new Request(`https://app.test/api/v2/prod/offline-pwa/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: createdJson.version, lighthousePwaScore: 99 }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number };
    expect(patchedJson.version).toBe(2);

    const stream = await handleF34Stream(
      new Request(`https://app.test/api/v2/prod/offline-pwa/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF34Get(
      new Request(`https://app.test/api/v2/prod/offline-pwa/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF34Delete(
      new Request(`https://app.test/api/v2/prod/offline-pwa/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([2]);

    const resurrect = await handleF34Create(
      new Request("https://app.test/api/v2/prod/offline-pwa", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f34" },
        body: JSON.stringify({ ...VALID_PAYLOAD, pushTitle: "Mutated after delete" }),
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
      pushKey: TEST_PUSH_KEY,
    };

    const first = await handleF34Create(
      new Request("https://app.test/api/v2/prod/offline-pwa", {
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
      pendingMutations: number;
      latencyMs: number;
    };
    expect(json.status).toBe("DEGRADED_SYNCED");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.pendingMutations).toBe(2);
    expect(json.latencyMs).toBeLessThan(F34_DEGRADED_LATENCY_SLA_MS);

    const limited = await handleF34Create(
      new Request("https://app.test/api/v2/prod/offline-pwa", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

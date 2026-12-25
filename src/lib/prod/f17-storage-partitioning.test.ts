import { describe, expect, it } from "vitest";

import { signProdBearerToken, type ProdAuthDeps, type ProdRole } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { StoragePartitionCatalogRow } from "@/lib/prod/batch04-repositories";

import {
  computeBackupManifestSha256,
  computeTenantBucket,
  evaluateStoragePartitionPlan,
  F17_EVENT_TYPE,
  F17_FEATURE_CODE,
  handleF17Create,
  handleF17Delete,
  handleF17Get,
  handleF17List,
  handleF17Patch,
  handleF17Stream,
} from "./f17-storage-partitioning";

const TEST_HMAC = new Uint8Array(32).fill(17);

function createHarness(rateLimitCapacity = 60) {
  const rows = new Map<string, StoragePartitionCatalogRow>();
  const usage: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];

  const repo: FeatureStateRepository<
    StoragePartitionCatalogRow,
    { readonly partitionKey: string; readonly retentionDays: number }
  > = {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      for (const r of rows.values()) {
        if (r.tenantId === tenantId && r.idempotencyKey === idempotencyKey) return r;
      }
      return null;
    },
    async findById(tenantId, id) {
      const r = rows.get(id);
      if (!r || r.tenantId !== tenantId || r.deletedAt !== null) return null;
      return r;
    },
    async list(tenantId) {
      return Array.from(rows.values()).filter((r) => r.tenantId === tenantId && r.deletedAt === null);
    },
    async create(input: CreateStateInput & { partitionKey: string; retentionDays: number }) {
      const now = new Date();
      const row: StoragePartitionCatalogRow = {
        id: `f17-${rows.size + 1}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        partitionKey: input.partitionKey,
        retentionDays: input.retentionDays,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.set(row.id, row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & { partitionKey?: string; retentionDays?: number },
    ) {
      const r = rows.get(input.id);
      if (!r || r.tenantId !== input.tenantId || r.deletedAt !== null || r.version !== input.expectedVersion) {
        return null;
      }
      const next: StoragePartitionCatalogRow = {
        ...r,
        status: input.status,
        payloadHash: input.payloadHash,
        partitionKey: input.partitionKey ?? r.partitionKey,
        retentionDays: input.retentionDays ?? r.retentionDays,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        version: r.version + 1,
        updatedAt: new Date(),
      };
      rows.set(next.id, next);
      return next;
    },
    async softDelete(tenantId, id) {
      const r = rows.get(id);
      if (!r || r.tenantId !== tenantId || r.deletedAt !== null) return false;
      rows.set(id, { ...r, deletedAt: new Date(), status: "ARCHIVED" });
      return true;
    },
  };

  const usageLedger: ProdUsageLedgerRepository = {
    async recordUsage(u) {
      usage.push({ tenantId: u.tenantId, featureCode: u.featureCode, unitsConsumed: u.unitsConsumed });
    },
    async sumUsage(tenantId, featureCode) {
      return usage
        .filter((u) => u.tenantId === tenantId && u.featureCode === featureCode)
        .reduce((acc, u) => acc + u.unitsConsumed, 0);
    },
  };

  const authDeps: ProdAuthDeps = {
    getSessionFn: async () => null,
    findApiKeyByHash: async () => null,
    findSessionMembership: async () => null,
    getBearerSigningKey: () => TEST_HMAC,
  };

  const makeAuth = (tenantId: string, actorId: string, roles: readonly ProdRole[]) => ({
    authorization: `Bearer ${signProdBearerToken({ tenantId, actorId, roles, exp: Math.floor(Date.now() / 1000) + 300 }, TEST_HMAC)}`,
  });

  return {
    deps: {
      repo,
      usageLedger,
      authDeps,
      resilience: new TenantResilienceController(5, 30_000, 15_000, rateLimitCapacity, 0),
      hmacKey: TEST_HMAC,
    },
    usageLedger,
    makeAuth,
  };
}

const SAMPLE_OBJECTS = [
  {
    objectKey: "backups/2026-12/part-001.parquet",
    sizeBytes: 524_288,
    sha256: "a".repeat(64),
    storageClass: "warm" as const,
  },
  {
    objectKey: "backups/2026-12/part-002.parquet",
    sizeBytes: 1_048_576,
    sha256: "b".repeat(64),
    storageClass: "cold_archive" as const,
  },
];

describe("R06-F17 Postgres/Object-Store Partitioning & Backup", () => {
  it("computes deterministic tenant-hash partitions, retention pruning, backup integrity, and <90ms P95 reads", () => {
    const expectedManifest = computeBackupManifestSha256(SAMPLE_OBJECTS);
    const bucketA = computeTenantBucket("tenant-alpha", 64);
    const bucketRepeat = computeTenantBucket("tenant-alpha", 64);
    expect(bucketA).toBe(bucketRepeat);
    expect(bucketA).toBeGreaterThanOrEqual(0);
    expect(bucketA).toBeLessThan(64);

    const res = evaluateStoragePartitionPlan(
      "tenant-alpha",
      {
        tableName: "interview_events",
        bucketCount: 64,
        periodMonth: "2026-12",
        retentionDays: 90,
        coldArchiveAfterDays: 30,
        indexSelectivity: 0.04,
        estimatedRows: 500_000,
        backupObjects: SAMPLE_OBJECTS,
        expectedManifestSha256: expectedManifest,
        existingPartitions: [
          { partitionKey: "interview_events_2026_12", ageDays: 10, rowCount: 50_000, sizeGb: 1.2 },
          { partitionKey: "interview_events_2026_10", ageDays: 45, rowCount: 80_000, sizeGb: 2.5 },
          { partitionKey: "interview_events_2026_08", ageDays: 120, rowCount: 110_000, sizeGb: 4.75 },
        ],
        simulateDegraded: false,
      },
      false,
    );

    expect(res.tenantBucket).toBe(bucketA);
    expect(res.rangeStartIso).toBe("2026-12-01T00:00:00.000Z");
    expect(res.rangeEndIso).toBe("2027-01-01T00:00:00.000Z");
    expect(res.partitionKey).toBe(`interview_events_b${String(bucketA).padStart(4, "0")}_2026_12`);
    expect(res.retainHotCount).toBe(1);
    expect(res.coldArchiveEligibleCount).toBe(1);
    expect(res.purgeEligibleCount).toBe(1);
    expect(res.reclaimableGb).toBe(4.75);
    expect(res.manifestIntegrityVerified).toBe(true);
    expect(res.totalBackupBytes).toBe(1_572_864);
    expect(res.readLatencySlaCompliant).toBe(true);
    expect(res.estimatedP95ReadLatencyMs).toBeLessThan(90);

    const tampered = evaluateStoragePartitionPlan(
      "tenant-alpha",
      {
        tableName: "interview_events",
        bucketCount: 64,
        periodMonth: "2026-12",
        retentionDays: 90,
        coldArchiveAfterDays: 30,
        indexSelectivity: 0.04,
        estimatedRows: 500_000,
        backupObjects: SAMPLE_OBJECTS,
        expectedManifestSha256: "f".repeat(64),
        existingPartitions: [],
        simulateDegraded: false,
      },
      false,
    );
    expect(tampered.manifestIntegrityVerified).toBe(false);
  });

  it("enforces fail-closed auth, rejects spoofed headers, blocks viewer writes, and validates Zod schemas", async () => {
    const { deps, makeAuth } = createHarness();
    const unauth = await handleF17List(
      new Request("https://app.test/api/v2/prod/storage-partitioning", {
        headers: { "x-tenant-id": "spoof", "x-actor-roles": "owner" },
      }),
      deps,
    );
    expect(unauth.status).toBe(401);

    const viewerWrite = await handleF17Create(
      new Request("https://app.test/api/v2/prod/storage-partitioning", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["viewer"]) },
        body: JSON.stringify({
          tableName: "audit_logs",
          periodMonth: "2026-12",
          backupObjects: SAMPLE_OBJECTS,
        }),
      }),
      deps,
    );
    expect(viewerWrite.status).toBe(403);

    const badPayload = await handleF17Create(
      new Request("https://app.test/api/v2/prod/storage-partitioning", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["member"]) },
        body: JSON.stringify({
          tableName: "audit_logs",
          periodMonth: "2026-13",
          backupObjects: [],
        }),
      }),
      deps,
    );
    expect(badPayload.status).toBe(400);
  });

  it("handles full CRUD, idempotency, optimistic locking, soft-delete resurrection block, immutable ledger, IDOR, CloudEvents, and SSE", async () => {
    const { deps, usageLedger, makeAuth } = createHarness();
    const authA = makeAuth("tenant-a", "actor-a", ["member"]);
    const authB = makeAuth("tenant-b", "actor-b", ["member"]);
    const payload = {
      tableName: "dossier_artifacts",
      bucketCount: 32,
      periodMonth: "2026-12",
      retentionDays: 90,
      coldArchiveAfterDays: 30,
      backupObjects: SAMPLE_OBJECTS,
      existingPartitions: [
        { partitionKey: "dossier_artifacts_2026_07", ageDays: 150, rowCount: 90_000, sizeGb: 3.2 },
      ],
    };

    const c1 = await handleF17Create(
      new Request("https://app.test/api/v2/prod/storage-partitioning", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f17-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(c1.status).toBe(201);
    const created = (await c1.json()) as {
      id: string;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(created.auditChecksum).toHaveLength(64);
    expect(created.event.specversion).toBe("1.0");
    expect(created.event.type).toBe(F17_EVENT_TYPE);

    const replay = await handleF17Create(
      new Request("https://app.test/api/v2/prod/storage-partitioning", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f17-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(replay.status).toBe(200);

    const conflict = await handleF17Create(
      new Request("https://app.test/api/v2/prod/storage-partitioning", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f17-1", ...authA },
        body: JSON.stringify({ ...payload, retentionDays: 180 }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const idor = await handleF17Get(
      new Request(`https://app.test/api/v2/prod/storage-partitioning/${created.id}`, { headers: authB }),
      created.id,
      deps,
    );
    expect(idor.status).toBe(404);

    const pOk = await handleF17Patch(
      new Request(`https://app.test/api/v2/prod/storage-partitioning/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, retentionDays: 120, status: "VERIFIED" }),
      }),
      created.id,
      deps,
    );
    expect(pOk.status).toBe(200);
    const patched = (await pOk.json()) as { version: number; retentionDays: number; auditChecksum: string };
    expect(patched.version).toBe(2);
    expect(patched.retentionDays).toBe(120);
    expect(patched.auditChecksum).not.toBe(created.auditChecksum);

    const pStale = await handleF17Patch(
      new Request(`https://app.test/api/v2/prod/storage-partitioning/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, retentionDays: 60 }),
      }),
      created.id,
      deps,
    );
    expect(pStale.status).toBe(409);

    const sse = await handleF17Stream(
      new Request(`https://app.test/api/v2/prod/storage-partitioning/${created.id}/stream`, { headers: authA }),
      created.id,
      deps,
    );
    expect(sse.status).toBe(200);
    expect(await sse.text()).toContain(F17_EVENT_TYPE);

    const del = await handleF17Delete(
      new Request(`https://app.test/api/v2/prod/storage-partitioning/${created.id}`, {
        method: "DELETE",
        headers: authA,
      }),
      created.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F17_FEATURE_CODE)).toBe(1);

    const resurrect = await handleF17Create(
      new Request("https://app.test/api/v2/prod/storage-partitioning", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f17-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces per-tenant 429 rate limits and < 500ms degraded fallback", async () => {
    const { deps, makeAuth } = createHarness(1);
    const auth = makeAuth("tenant-rl", "actor-rl", ["member"]);
    const ok = await handleF17Create(
      new Request("https://app.test/api/v2/prod/storage-partitioning", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({
          tableName: "backup_catalog",
          periodMonth: "2026-12",
          simulateDegraded: true,
          backupObjects: SAMPLE_OBJECTS,
        }),
      }),
      deps,
    );
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as { degradedFallbackUsed: boolean; latencyMs: number };
    expect(body.degradedFallbackUsed).toBe(true);
    expect(body.latencyMs).toBeLessThan(500);

    const limited = await handleF17List(
      new Request("https://app.test/api/v2/prod/storage-partitioning", { headers: auth }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

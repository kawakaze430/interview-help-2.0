import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { RegionalShardDirectoryRow } from "@/lib/prod/batch08-repositories";
import {
  evaluateMultiRegionTopology,
  F36_EVENT_TYPE,
  handleF36Create,
  handleF36Delete,
  handleF36Get,
  handleF36List,
  handleF36Patch,
  handleF36Stream,
} from "@/lib/prod/f36-multi-region";

const TEST_HMAC = new Uint8Array(32).fill(36);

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
  RegionalShardDirectoryRow,
  { readonly homeRegion: string; readonly replicaRegionsCount: number }
> {
  const store = new Map<string, RegionalShardDirectoryRow>();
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
        readonly homeRegion: string;
        readonly replicaRegionsCount: number;
      },
    ) {
      const row: RegionalShardDirectoryRow = {
        id: `f36-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        homeRegion: input.homeRegion,
        replicaRegionsCount: input.replicaRegionsCount,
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
        readonly homeRegion?: string;
        readonly replicaRegionsCount?: number;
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
      const next: RegionalShardDirectoryRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        homeRegion: input.homeRegion ?? row.homeRegion,
        replicaRegionsCount: input.replicaRegionsCount ?? row.replicaRegionsCount,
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
  homeRegion: "us-east-1" as const,
  replicaRegions: ["us-west-2", "eu-west-1", "ap-south-1"] as (
    | "us-west-2"
    | "eu-west-1"
    | "ap-south-1"
  )[],
  residencyZone: "GLOBAL" as const,
  replicationMode: "ACTIVE_ACTIVE" as const,
  consistencyLevel: "STRONG_QUORUM" as const,
  maxEdgeTtfbMs: 80,
  simulateDegraded: false,
};

describe("R06-F36 Active-Active Multi-Region Geo-Replication", () => {
  it("computes deterministic Geo-DNS routing table, quorum, SHA-256 digest, and <80ms P95 edge TTFB SLA", () => {
    const evalNormal = evaluateMultiRegionTopology("tenant-a", VALID_PAYLOAD, false);
    expect(evalNormal.replicaRegionsCount).toBe(4);
    expect(evalNormal.quorumSize).toBe(3);
    expect(evalNormal.writeQuorumMet).toBe(true);
    expect(evalNormal.readQuorumMet).toBe(true);
    expect(evalNormal.residencyCompliant).toBe(true);
    expect(evalNormal.edgeTtfbSlaMet).toBe(true);
    expect(evalNormal.globalP95EdgeTtfbMs).toBeLessThan(80);
    expect(evalNormal.routingTableDigestSha256).toMatch(/^[0-9a-f]{64}$/);
    const totalWeight = evalNormal.routingTable.reduce((acc, r) => acc + r.weight, 0);
    expect(totalWeight).toBe(100);

    // Deterministic digest check
    const evalAgain = evaluateMultiRegionTopology("tenant-a", VALID_PAYLOAD, false);
    expect(evalAgain.routingTableDigestSha256).toBe(evalNormal.routingTableDigestSha256);

    // Tenant isolation in digest and Geo-DNS hostnames
    const evalOtherTenant = evaluateMultiRegionTopology("tenant-b", VALID_PAYLOAD, false);
    expect(evalOtherTenant.routingTableDigestSha256).not.toBe(evalNormal.routingTableDigestSha256);

    // Degraded mode collapses to single-region fallback within < 500ms SLA
    const evalDegraded = evaluateMultiRegionTopology("tenant-a", VALID_PAYLOAD, true);
    expect(evalDegraded.replicaRegionsCount).toBe(1);
    expect(evalDegraded.activeRegions).toEqual(["us-east-1"]);
    expect(evalDegraded.quorumSize).toBe(1);
    expect(evalDegraded.degradedFallbackUsed).toBe(true);
    expect(evalDegraded.degradedFallbackSlaMet).toBe(true);
    expect(evalDegraded.evaluationLatencyMs).toBeLessThan(500);
  });

  it("enforces fail-closed auth 401/403, Zod validation 400, and data-residency guard 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF36List(new Request("https://app.test/api/v2/prod/multi-region"), {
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

    const forbidden = await handleF36Create(
      new Request("https://app.test/api/v2/prod/multi-region", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("member"), hmacKey: TEST_HMAC },
    );
    expect(forbidden.status).toBe(403);

    const invalidRegion = await handleF36Create(
      new Request("https://app.test/api/v2/prod/multi-region", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ homeRegion: "mars-1", replicaRegions: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC },
    );
    expect(invalidRegion.status).toBe(400);

    const residencyViolation = await handleF36Create(
      new Request("https://app.test/api/v2/prod/multi-region", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          homeRegion: "eu-west-1",
          replicaRegions: ["eu-central-1", "us-east-1"],
          residencyZone: "EU_ONLY",
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC },
    );
    expect(residencyViolation.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
    };

    const created = await handleF36Create(
      new Request("https://app.test/api/v2/prod/multi-region", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f36" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      version: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F36_EVENT_TYPE);
    expect(createdJson.auditChecksum).toMatch(/^[0-9a-f]{64}$/);

    const replay = await handleF36Create(
      new Request("https://app.test/api/v2/prod/multi-region", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f36" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF36Create(
      new Request("https://app.test/api/v2/prod/multi-region", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f36" },
        body: JSON.stringify({ ...VALID_PAYLOAD, homeRegion: "eu-west-1" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF36Patch(
      new Request(`https://app.test/api/v2/prod/multi-region/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "DRAINING" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF36Patch(
      new Request(`https://app.test/api/v2/prod/multi-region/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "DRAINING" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as {
      version: number;
      status: string;
      auditChecksum: string;
    };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("DRAINING");
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const stream = await handleF36Stream(
      new Request(`https://app.test/api/v2/prod/multi-region/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await stream.text();
    expect(sseText).toContain(`event: ${F36_EVENT_TYPE}`);

    const idor = await handleF36Get(
      new Request(`https://app.test/api/v2/prod/multi-region/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF36Delete(
      new Request(`https://app.test/api/v2/prod/multi-region/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    const delJson = (await del.json()) as { usageRefunded: boolean; status: string };
    expect(delJson.status).toBe("ARCHIVED");
    expect(delJson.usageRefunded).toBe(false);
    expect(usageLedger.entries).toEqual([4]);

    // Resurrection blocked with 404 even when payload differs
    const resurrect = await handleF36Create(
      new Request("https://app.test/api/v2/prod/multi-region", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f36" },
        body: JSON.stringify({ ...VALID_PAYLOAD, homeRegion: "ap-northeast-1" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded <500ms single-region fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF36Create(
      new Request("https://app.test/api/v2/prod/multi-region", {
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
      replicaRegionsCount: number;
      latencyMs: number;
    };
    expect(json.status).toBe("DEGRADED_SINGLE_REGION");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.replicaRegionsCount).toBe(1);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF36Create(
      new Request("https://app.test/api/v2/prod/multi-region", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

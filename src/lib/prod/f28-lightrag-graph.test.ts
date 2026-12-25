import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { GraphSyncEntityRow } from "@/lib/prod/batch06-repositories";
import {
  evaluateLightRagGraph,
  F28_EVENT_TYPE,
  handleF28Create,
  handleF28Delete,
  handleF28Get,
  handleF28List,
  handleF28Patch,
  handleF28Stream,
} from "@/lib/prod/f28-lightrag-graph";

const TEST_HMAC = new Uint8Array(32).fill(28);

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
  GraphSyncEntityRow,
  { readonly graphNamespace: string; readonly hopCount: number }
> {
  const store = new Map<string, GraphSyncEntityRow>();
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
        readonly graphNamespace: string;
        readonly hopCount: number;
      },
    ) {
      const row: GraphSyncEntityRow = {
        id: `f28-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        graphNamespace: input.graphNamespace,
        hopCount: input.hopCount,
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
        readonly graphNamespace?: string;
        readonly hopCount?: number;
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
      const next: GraphSyncEntityRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        graphNamespace: input.graphNamespace ?? row.graphNamespace,
        hopCount: input.hopCount ?? row.hopCount,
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
  graphNamespace: "talent-rag-v1",
  seedEntityIds: ["role-staff-eng"],
  entities: [
    { id: "role-staff-eng", label: "Staff Engineer", type: "role", weight: 1.0 },
    { id: "skill-distributed", label: "Distributed Systems", type: "skill", weight: 0.9 },
    { id: "skill-consensus", label: "Raft Consensus", type: "skill", weight: 0.8 },
    { id: "topic-quorum", label: "Quorum Reads", type: "topic", weight: 0.7 },
  ],
  edges: [
    { from: "role-staff-eng", to: "skill-distributed", relation: "requires", weight: 1.0 },
    { from: "skill-distributed", to: "skill-consensus", relation: "includes", weight: 0.9 },
    { from: "skill-distributed", to: "role-staff-eng", relation: "reinforces", weight: 0.5 },
    { from: "skill-consensus", to: "topic-quorum", relation: "covers", weight: 0.8 },
  ],
  maxHops: 2,
  maxResults: 10,
  minScore: 0,
  simulateDegraded: false,
};

describe("R06-F28 LightRAG Multi-Hop Context Enrichment", () => {
  it("runs deterministic 2-hop BFS traversal with cycle guard, subgraph digest, and < 200ms SLA", () => {
    const first = evaluateLightRagGraph(VALID_PAYLOAD, false);
    const second = evaluateLightRagGraph(VALID_PAYLOAD, false);

    expect(first.effectiveMaxHops).toBe(2);
    expect(first.nodes.map((n) => n.id)).toEqual([
      "role-staff-eng",
      "skill-distributed",
      "skill-consensus",
    ]);
    expect(first.cycleGuardHits).toBe(1);
    expect(first.subgraphDigest).toBe(second.subgraphDigest);
    expect(first.queryLatencyMs).toBeLessThan(200);
    expect(first.slaTargetMet).toBe(true);

    const degraded = evaluateLightRagGraph(VALID_PAYLOAD, true);
    expect(degraded.effectiveMaxHops).toBe(1);
    expect(degraded.degradedFallbackUsed).toBe(true);
    expect(degraded.nodes.map((n) => n.id)).toEqual(["role-staff-eng", "skill-distributed"]);
    expect(degraded.queryLatencyMs).toBeLessThan(500);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF28List(new Request("https://app.test/api/v2/prod/lightrag-graph"), {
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

    const forbidden = await handleF28Create(
      new Request("https://app.test/api/v2/prod/lightrag-graph", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF28Create(
      new Request("https://app.test/api/v2/prod/lightrag-graph", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ graphNamespace: "" }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF28Create(
      new Request("https://app.test/api/v2/prod/lightrag-graph", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f28" },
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
    expect(createdJson.event.type).toBe(F28_EVENT_TYPE);

    const replay = await handleF28Create(
      new Request("https://app.test/api/v2/prod/lightrag-graph", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f28" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF28Create(
      new Request("https://app.test/api/v2/prod/lightrag-graph", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f28" },
        body: JSON.stringify({ ...VALID_PAYLOAD, graphNamespace: "other-ns" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF28Patch(
      new Request(`https://app.test/api/v2/prod/lightrag-graph/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF28Patch(
      new Request(`https://app.test/api/v2/prod/lightrag-graph/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);

    const stream = await handleF28Stream(
      new Request(`https://app.test/api/v2/prod/lightrag-graph/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF28Get(
      new Request(`https://app.test/api/v2/prod/lightrag-graph/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF28Delete(
      new Request(`https://app.test/api/v2/prod/lightrag-graph/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries.length).toBe(1);

    const resurrect = await handleF28Create(
      new Request("https://app.test/api/v2/prod/lightrag-graph", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f28" },
        body: JSON.stringify({ ...VALID_PAYLOAD, graphNamespace: "mutated" }),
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

    const first = await handleF28Create(
      new Request("https://app.test/api/v2/prod/lightrag-graph", {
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
      latencyMs: number;
    };
    expect(json.status).toBe("DEGRADED_COMPLETED");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF28Create(
      new Request("https://app.test/api/v2/prod/lightrag-graph", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

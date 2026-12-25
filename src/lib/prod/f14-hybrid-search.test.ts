import { describe, expect, it } from "vitest";

import { signProdBearerToken, type ProdAuthDeps, type ProdRole } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { SearchSyncCheckpointRow } from "@/lib/prod/batch03-repositories";

import {
  computeQuantizedCosineSimilarity,
  executeHybridSearch,
  F14_CONTRACT_ID,
  F14_EVENT_TYPE,
  F14_FEATURE_CODE,
  F14_P95_SLA_TARGET_MS,
  generateSyncCheckpointWatermark,
  handleF14Create,
  handleF14Delete,
  handleF14Get,
  handleF14List,
  handleF14Patch,
  handleF14Stream,
  type HybridSearchExecutionResult,
} from "./f14-hybrid-search";

const TEST_HMAC = new Uint8Array(32).fill(14);

function createHarness(rateLimitCapacity = 60) {
  const rows = new Map<string, SearchSyncCheckpointRow>();
  const usage: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];

  const repo: FeatureStateRepository<
    SearchSyncCheckpointRow,
    { readonly indexName: string; readonly fusedHitCount: number }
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
    async create(input: CreateStateInput & { indexName: string; fusedHitCount: number }) {
      const now = new Date();
      const row: SearchSyncCheckpointRow = {
        id: `f14-${rows.size + 1}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        indexName: input.indexName,
        fusedHitCount: input.fusedHitCount,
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
      input: UpdateStateInput & { indexName?: string; fusedHitCount?: number },
    ) {
      const r = rows.get(input.id);
      if (!r || r.tenantId !== input.tenantId || r.deletedAt !== null || r.version !== input.expectedVersion) {
        return null;
      }
      const next: SearchSyncCheckpointRow = {
        ...r,
        status: input.status,
        payloadHash: input.payloadHash,
        indexName: input.indexName ?? r.indexName,
        fusedHitCount: input.fusedHitCount ?? r.fusedHitCount,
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

describe("R06-F14 R24 Hybrid Lexical-Vector Search Adapter", () => {
  it("computes BM25 + quantized cosine similarity + RRF fusion ranking, enforces strict tenant filtering, and tracks < 45ms P95 SLA", () => {
    const result = executeHybridSearch(
      {
        indexName: "candidates-v1",
        queryText: "distributed rust kubernetes",
        queryVector: [100, 80, 10, 0],
        documents: [
          {
            docId: "doc-hybrid-top",
            tenantId: "tenant-a",
            title: "Staff Rust Engineer",
            content: "Builds distributed kubernetes control planes in rust.",
            quantizedVector: [98, 82, 12, 0],
          },
          {
            docId: "doc-lexical-only",
            tenantId: "tenant-a",
            title: "Kubernetes Operator",
            content: "Kubernetes deployment automation and distributed observability.",
            quantizedVector: [0, 0, 10, 120],
          },
          {
            docId: "doc-vector-only",
            tenantId: "tenant-a",
            title: "Systems Architect",
            content: "High throughput consensus protocols and storage engines.",
            quantizedVector: [95, 79, 15, 0],
          },
          {
            docId: "doc-other-tenant",
            tenantId: "tenant-b",
            title: "Staff Rust Kubernetes Distributed",
            content: "distributed rust kubernetes exact match from foreign tenant.",
            quantizedVector: [100, 80, 10, 0],
          },
        ],
        topK: 10,
        rrfK: 60,
        bm25K1: 1.5,
        bm25B: 0.75,
        lexicalWeight: 0.5,
        vectorWeight: 0.5,
        simulateDegraded: false,
      },
      "tenant-a",
      false,
    );

    expect(result.contractId).toBe(F14_CONTRACT_ID);
    expect(result.searchMode).toBe("HYBRID_RRF");
    expect(result.filteredOutByTenant).toBe(1);
    expect(result.tenantScopedDocsEvaluated).toBe(3);
    expect(result.fusedHits.map((h) => h.docId)).not.toContain("doc-other-tenant");
    expect(result.fusedHits[0]?.docId).toBe("doc-hybrid-top");
    expect(result.fusedHits[0]?.matchedSignals).toEqual(["lexical", "vector"]);
    expect(result.fusedHits[0]?.bm25Score).toBeGreaterThan(0);
    expect(result.fusedHits[0]?.cosineScore).toBeGreaterThan(0.99);
    expect(result.p95SlaTargetMs).toBe(F14_P95_SLA_TARGET_MS);
    expect(result.engineLatencyMs).toBeLessThan(F14_P95_SLA_TARGET_MS);
    expect(result.p95SlaMet).toBe(true);
    expect(result.syncCheckpointWatermark).toMatch(/^[a-f0-9]{64}$/);

    const sameWatermark = generateSyncCheckpointWatermark(
      "tenant-a",
      "candidates-v1",
      undefined,
      ["doc-vector-only", "doc-hybrid-top", "doc-lexical-only"],
    );
    expect(result.syncCheckpointWatermark).toBe(sameWatermark);
    expect(computeQuantizedCosineSimilarity([100, 0], [100, 0])).toBeCloseTo(1, 5);
    expect(computeQuantizedCosineSimilarity([100, 0], [0, 100])).toBeCloseTo(0, 5);
  });

  it("enforces fail-closed auth 401/403, rejects spoofed headers, and returns Zod 400 on invalid payloads", async () => {
    const { deps, makeAuth } = createHarness();

    const unauth = await handleF14List(
      new Request("https://app.test/api/v2/prod/hybrid-search", {
        headers: { "x-tenant-id": "spoof", "x-actor-id": "spoof", "x-actor-roles": "owner" },
      }),
      deps,
    );
    expect(unauth.status).toBe(401);

    const viewerWrite = await handleF14Create(
      new Request("https://app.test/api/v2/prod/hybrid-search", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["viewer"]) },
        body: JSON.stringify({
          indexName: "idx-1",
          queryText: "rust",
          documents: [{ docId: "d1", tenantId: "t1", title: "Rust", content: "Rust systems" }],
        }),
      }),
      deps,
    );
    expect(viewerWrite.status).toBe(403);

    const badPayload = await handleF14Create(
      new Request("https://app.test/api/v2/prod/hybrid-search", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["member"]) },
        body: JSON.stringify({
          indexName: "",
          queryText: "",
          documents: [],
        }),
      }),
      deps,
    );
    expect(badPayload.status).toBe(400);

    const crossTenantBody = await handleF14Create(
      new Request("https://app.test/api/v2/prod/hybrid-search", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["member"]) },
        body: JSON.stringify({
          indexName: "idx-1",
          queryText: "rust",
          targetTenantId: "t2",
          documents: [{ docId: "d1", tenantId: "t1", title: "Rust", content: "Rust systems" }],
        }),
      }),
      deps,
    );
    expect(crossTenantBody.status).toBe(403);
  });

  it("supports full CRUD lifecycle: 201 create, 200 idempotent replay, 409 conflict, IDOR 404, 200 PATCH, 409 stale version, CloudEvents 1.0, SSE, 200 DELETE, 404 resurrection blocked, and immutable ledger", async () => {
    const { deps, usageLedger, makeAuth } = createHarness();
    const authA = makeAuth("tenant-a", "actor-a", ["member"]);
    const authB = makeAuth("tenant-b", "actor-b", ["member"]);

    const payload = {
      indexName: "resume-search-idx",
      queryText: "distributed typescript",
      queryVector: [64, 64, 32],
      documents: [
        {
          docId: "res-1",
          tenantId: "tenant-a",
          title: "Principal TypeScript Engineer",
          content: "Distributed systems architecture in TypeScript and Node.js.",
          quantizedVector: [60, 62, 30],
        },
        {
          docId: "res-leak",
          tenantId: "tenant-b",
          title: "Foreign Tenant Resume",
          content: "Distributed TypeScript lead from tenant B.",
          quantizedVector: [64, 64, 32],
        },
      ],
    };

    const c1 = await handleF14Create(
      new Request("https://app.test/api/v2/prod/hybrid-search", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f14-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(c1.status).toBe(201);
    const created = (await c1.json()) as {
      id: string;
      version: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
      result: HybridSearchExecutionResult;
    };
    expect(created.event.specversion).toBe("1.0");
    expect(created.event.type).toBe(F14_EVENT_TYPE);
    expect(created.result.filteredOutByTenant).toBe(1);
    expect(created.result.fusedHitCount).toBe(1);

    const replay = await handleF14Create(
      new Request("https://app.test/api/v2/prod/hybrid-search", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f14-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(replay.status).toBe(200);

    const conflict = await handleF14Create(
      new Request("https://app.test/api/v2/prod/hybrid-search", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f14-1", ...authA },
        body: JSON.stringify({ ...payload, queryText: "different query" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const idor = await handleF14Get(
      new Request(`https://app.test/api/v2/prod/hybrid-search/${created.id}`, { headers: authB }),
      created.id,
      deps,
    );
    expect(idor.status).toBe(404);

    const patchOk = await handleF14Patch(
      new Request(`https://app.test/api/v2/prod/hybrid-search/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, queryText: "typescript architecture", status: "SYNCED" }),
      }),
      created.id,
      deps,
    );
    expect(patchOk.status).toBe(200);
    const patched = (await patchOk.json()) as { version: number; auditChecksum: string };
    expect(patched.version).toBe(2);
    expect(patched.auditChecksum).not.toBe(created.auditChecksum);

    const patchStale = await handleF14Patch(
      new Request(`https://app.test/api/v2/prod/hybrid-search/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, queryText: "stale update" }),
      }),
      created.id,
      deps,
    );
    expect(patchStale.status).toBe(409);

    const streamRes = await handleF14Stream(
      new Request(`https://app.test/api/v2/prod/hybrid-search/${created.id}/stream`, { headers: authA }),
      created.id,
      deps,
    );
    expect(streamRes.status).toBe(200);
    expect(streamRes.headers.get("content-type")).toContain("text/event-stream");
    const sseBody = await streamRes.text();
    expect(sseBody).toContain(F14_EVENT_TYPE);
    expect(sseBody).toContain("SEARCH_INDEX_SYNCED");
    expect(sseBody).toContain("HYBRID_FUSION_COMPLETED");

    const delRes = await handleF14Delete(
      new Request(`https://app.test/api/v2/prod/hybrid-search/${created.id}`, {
        method: "DELETE",
        headers: authA,
      }),
      created.id,
      deps,
    );
    expect(delRes.status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F14_FEATURE_CODE)).toBe(1);

    // Resurrection blocked even if payload differs (404 MUST precede 409)
    const resurrectSame = await handleF14Create(
      new Request("https://app.test/api/v2/prod/hybrid-search", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f14-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(resurrectSame.status).toBe(404);

    const resurrectDiff = await handleF14Create(
      new Request("https://app.test/api/v2/prod/hybrid-search", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f14-1", ...authA },
        body: JSON.stringify({ ...payload, queryText: "attempted resurrection with new payload" }),
      }),
      deps,
    );
    expect(resurrectDiff.status).toBe(404);
  });

  it("executes degraded < 500ms BM25-only fallback and enforces per-tenant 429 rate limiting", async () => {
    const { deps, makeAuth } = createHarness(1);
    const auth = makeAuth("tenant-rl", "actor-rl", ["member"]);

    const first = await handleF14Create(
      new Request("https://app.test/api/v2/prod/hybrid-search", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({
          indexName: "jobs-idx",
          queryText: "postgres vector",
          queryVector: [120, 40, 10],
          documents: [
            {
              docId: "bm25-match",
              tenantId: "tenant-rl",
              title: "Postgres Engineer",
              content: "Indexing postgres vector extensions for search.",
              quantizedVector: [10, 10, 10],
            },
            {
              docId: "vector-only-match",
              tenantId: "tenant-rl",
              title: "Unrelated Title",
              content: "No lexical overlap at all.",
              quantizedVector: [120, 40, 10],
            },
          ],
          simulateDegraded: true,
        }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as {
      degradedFallbackUsed: boolean;
      latencyMs: number;
      result: HybridSearchExecutionResult;
    };
    expect(firstBody.degradedFallbackUsed).toBe(true);
    expect(firstBody.latencyMs).toBeLessThan(500);
    expect(firstBody.result.searchMode).toBe("BM25_ONLY_DEGRADED");
    expect(firstBody.result.fusedHits).toHaveLength(1);
    expect(firstBody.result.fusedHits[0]?.docId).toBe("bm25-match");
    expect(firstBody.result.fusedHits[0]?.cosineScore).toBeNull();
    expect(firstBody.result.fusedHits[0]?.vectorRank).toBeNull();

    const limited = await handleF14List(
      new Request("https://app.test/api/v2/prod/hybrid-search", { headers: auth }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { ProjectKnowledgeGraphRow } from "@/lib/prod/batch12-repositories";
import {
  handleF59Create,
  handleF59Delete,
  handleF59Get,
  handleF59List,
  handleF59Patch,
  handleF59Stream,
  queryProjectKnowledgeGraph,
  validateDagKahn,
} from "@/lib/prod/f59-project-knowledge-graph";

const TEST_HMAC = new Uint8Array(32).fill(59);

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
  ProjectKnowledgeGraphRow,
  { readonly nodeCount: number; readonly twoHopMatchesCount: number }
> {
  const store = new Map<string, ProjectKnowledgeGraphRow>();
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
      input: CreateStateInput & { readonly nodeCount: number; readonly twoHopMatchesCount: number },
    ) {
      const row: ProjectKnowledgeGraphRow = {
        id: `f59-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        nodeCount: input.nodeCount,
        twoHopMatchesCount: input.twoHopMatchesCount,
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
      input: UpdateStateInput & { readonly nodeCount?: number; readonly twoHopMatchesCount?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: ProjectKnowledgeGraphRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        nodeCount: input.nodeCount ?? row.nodeCount,
        twoHopMatchesCount: input.twoHopMatchesCount ?? row.twoHopMatchesCount,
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
  queryPrompt: "Tell me about a latency bug fix that improved checkout metrics",
  nodes: [
    { id: "role-1", kind: "role" as const, label: "Staff SWE Payments", summary: "Led core checkout services" },
    { id: "bug-1", kind: "bug_fix" as const, label: "Connection Pool Leak", summary: "Fixed checkout latency spike under load" },
    { id: "metric-1", kind: "metric" as const, label: "p99 Latency -42%", summary: "Cut p99 checkout latency from 920ms to 530ms" },
  ],
  edges: [
    { from: "role-1", to: "bug-1", relation: "resolved" as const },
    { from: "bug-1", to: "metric-1", relation: "improved" as const },
  ],
  simulateDegraded: false,
};

describe("R06-F59 Personal Project Knowledge Graph", () => {
  it("validates acyclic graphs with Kahn algorithm and runs <150ms 2-hop proof lookup", () => {
    const dag = validateDagKahn(
      VALID_PAYLOAD.nodes.map((n) => n.id),
      VALID_PAYLOAD.edges,
    );
    expect(dag.ok).toBe(true);
    if (dag.ok) {
      const res = queryProjectKnowledgeGraph(VALID_PAYLOAD, dag.order, false, 12);
      expect(res.dagAcyclicVerified).toBe(true);
      expect(res.twoHopMatches.length).toBeGreaterThanOrEqual(2);
      expect(res.lookupWithinSla).toBe(true);
    }
  });

  it("enforces fail-closed auth 401/403 and rejects cyclic graphs with 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF59List(new Request("https://app.test/api/v2/prod/project-knowledge-graph"), {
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

    const forbidden = await handleF59Create(
      new Request("https://app.test/api/v2/prod/project-knowledge-graph", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const cyclic = await handleF59Create(
      new Request("https://app.test/api/v2/prod/project-knowledge-graph", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          edges: [
            { from: "role-1", to: "bug-1", relation: "resolved" },
            { from: "bug-1", to: "role-1", relation: "depends_on" },
          ],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(cyclic.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF59Create(
      new Request("https://app.test/api/v2/prod/project-knowledge-graph", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f59" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      nodeCount: number;
      event: { specversion: string };
    };
    expect(createdJson.nodeCount).toBe(3);
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF59Create(
      new Request("https://app.test/api/v2/prod/project-knowledge-graph", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f59" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF59Create(
      new Request("https://app.test/api/v2/prod/project-knowledge-graph", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f59" },
        body: JSON.stringify({ ...VALID_PAYLOAD, queryPrompt: "Different prompt query" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF59Patch(
      new Request(`https://app.test/api/v2/prod/project-knowledge-graph/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "VERIFIED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF59Stream(
      new Request(`https://app.test/api/v2/prod/project-knowledge-graph/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF59Get(
      new Request(`https://app.test/api/v2/prod/project-knowledge-graph/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF59Delete(
      new Request(`https://app.test/api/v2/prod/project-knowledge-graph/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF59Create(
      new Request("https://app.test/api/v2/prod/project-knowledge-graph", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f59" },
        body: JSON.stringify({ ...VALID_PAYLOAD, queryPrompt: "Resurrect attempt" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded 1-hop fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF59Create(
      new Request("https://app.test/api/v2/prod/project-knowledge-graph", {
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

    const limited = await handleF59Create(
      new Request("https://app.test/api/v2/prod/project-knowledge-graph", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

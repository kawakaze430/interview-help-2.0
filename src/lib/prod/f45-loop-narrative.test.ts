import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { LoopNarrativeSessionRow } from "@/lib/prod/batch09-repositories";
import {
  analyzeLoopNarrative,
  F45_EVENT_TYPE,
  handleF45Create,
  handleF45Delete,
  handleF45Get,
  handleF45List,
  handleF45Patch,
  handleF45Stream,
} from "@/lib/prod/f45-loop-narrative";

const TEST_HMAC = crypto.getRandomValues(new Uint8Array(32));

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
  LoopNarrativeSessionRow,
  { readonly loopKey: string; readonly duplicateWarningCnt: number }
> {
  const store = new Map<string, LoopNarrativeSessionRow>();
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
      input: CreateStateInput & { readonly loopKey: string; readonly duplicateWarningCnt: number },
    ) {
      const row: LoopNarrativeSessionRow = {
        id: `f45-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        loopKey: input.loopKey,
        duplicateWarningCnt: input.duplicateWarningCnt,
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
      input: UpdateStateInput & { readonly loopKey?: string; readonly duplicateWarningCnt?: number },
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
      const next: LoopNarrativeSessionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        loopKey: input.loopKey ?? row.loopKey,
        duplicateWarningCnt: input.duplicateWarningCnt ?? row.duplicateWarningCnt,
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
  loopKey: "staff-backend-loop-2026",
  rounds: [
    {
      roundNumber: 1,
      interviewerName: "Maya Lin",
      storyId: "star-db-sharding",
      storySummary:
        "Redesigned PostgreSQL sharding migration reducing checkout tail latency by forty percent",
      metricsUsed: ["p99 latency -40%"],
    },
    {
      roundNumber: 2,
      interviewerName: "David Okafor",
      storyId: "star-db-sharding",
      storySummary: "Repeated the database sharding migration win for checkout speed",
      metricsUsed: ["p99 latency -40%"],
    },
    {
      roundNumber: 3,
      interviewerName: "Priya Nair",
      storyId: "star-postgres-partition",
      storySummary:
        "Redesigned PostgreSQL sharding migration reducing checkout tail latency drastically",
      metricsUsed: ["throughput +2x"],
    },
  ],
  candidateStoryBank: [
    {
      storyId: "star-db-sharding",
      storySummary: "Redesigned PostgreSQL sharding migration reducing checkout tail latency",
      tags: ["scale"],
    },
    {
      storyId: "star-zero-downtime-auth",
      storySummary: "Built token rotation pipeline preventing session outages during key rotation",
      tags: ["security"],
    },
  ],
  simulateDegraded: false,
};

describe("R06-F45 Multi-Round Loop Narrative Threader", () => {
  it("detects exact storyId repeats, high Jaccard semantic overlap across rounds, and suggests fresh stories", () => {
    const res = analyzeLoopNarrative(VALID_PAYLOAD, false);
    expect(res.slaMet).toBe(true);
    expect(res.roundsCovered).toEqual([1, 2, 3]);
    expect(res.duplicateWarningCnt).toBeGreaterThanOrEqual(2);
    expect(res.duplicateWarnings.some((w) => w.reason === "EXACT_STORY_ID")).toBe(true);
    expect(res.duplicateWarnings.some((w) => w.reason === "SEMANTIC_JACCARD_OVERLAP")).toBe(true);
    expect(res.reusedMetrics).toEqual(["p99 latency -40%"]);
    expect(res.suggestedFreshStories.map((s) => s.storyId)).toEqual(["star-zero-downtime-auth"]);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF45List(
      new Request("https://app.test/api/v2/prod/loop-narrative"),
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

    const forbidden = await handleF45Create(
      new Request("https://app.test/api/v2/prod/loop-narrative", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("member") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF45Create(
      new Request("https://app.test/api/v2/prod/loop-narrative", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ loopKey: "x", rounds: [] }),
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

    const created = await handleF45Create(
      new Request("https://app.test/api/v2/prod/loop-narrative", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f45" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      duplicateWarningCnt: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("WARNED");
    expect(createdJson.duplicateWarningCnt).toBeGreaterThanOrEqual(2);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F45_EVENT_TYPE);

    const replay = await handleF45Create(
      new Request("https://app.test/api/v2/prod/loop-narrative", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f45" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF45Create(
      new Request("https://app.test/api/v2/prod/loop-narrative", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f45" },
        body: JSON.stringify({ ...VALID_PAYLOAD, loopKey: "different-loop-key" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF45Patch(
      new Request(`https://app.test/api/v2/prod/loop-narrative/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "LOCKED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF45Patch(
      new Request(`https://app.test/api/v2/prod/loop-narrative/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "LOCKED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);

    const stream = await handleF45Stream(
      new Request(`https://app.test/api/v2/prod/loop-narrative/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF45Get(
      new Request(`https://app.test/api/v2/prod/loop-narrative/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF45Delete(
      new Request(`https://app.test/api/v2/prod/loop-narrative/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([3]);

    const resurrect = await handleF45Create(
      new Request("https://app.test/api/v2/prod/loop-narrative", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f45" },
        body: JSON.stringify({ ...VALID_PAYLOAD, loopKey: "resurrect-attempt" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded < 500ms fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    resilience.setDegraded("tenant-a", true);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF45Create(
      new Request("https://app.test/api/v2/prod/loop-narrative", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: false }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      latencyMs: number;
    };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF45Create(
      new Request("https://app.test/api/v2/prod/loop-narrative", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

it("keeps saved rounds private to their author, rejects bad cursors and returns only supplied alternatives", async () => {
  const repo = makeFakeRepo();
  const usageLedger = makeFakeLedger();
  const authDeps = makeAuthDeps();
  const deps = { repo, authDeps, usageLedger, hmacKey: TEST_HMAC };
  const url = "https://app.test/api/v2/prod/loop-narrative";
  const bad = await handleF45List(new Request(url + "?limit=1.5"), deps);
  expect(bad.status).toBe(400);
  expect((await handleF45List(new Request(url + "?before=.."), deps)).status).toBe(400);
  const body = { ...VALID_PAYLOAD, candidateStoryBank: [], reuseReason: "Requested follow-up" };
  const create = (key: string) => handleF45Create(new Request(url, {
    method: "POST", body: JSON.stringify(body), headers: { "idempotency-key": key },
  }), deps);
  expect((await create("")).status).toBe(400);
  const saved = await (await create("first")).json();
  expect(saved.result.suggestedFreshStories).toEqual([]);
  expect(saved.input.rounds).toEqual(body.rounds);
  const other = { ...deps, authDeps: { ...authDeps,
    findSessionMembership: async () => ({ ...await authDeps.findSessionMembership(), actorId: "other" }),
  } };
  expect((await handleF45Get(new Request(url), saved.id, other)).status).toBe(404);
  expect((await (await handleF45List(new Request(url), other)).json()).items).toEqual([]);
  const patch = (update: object) => handleF45Patch(new Request(url, {
    method: "PATCH", body: JSON.stringify(update),
  }), saved.id, deps);
  expect((await patch({ rounds: [] })).status).toBe(400);
  expect((await patch({ expectedVersion: 1 })).status).toBe(400);
  expect((await patch({ expectedVersion: 1, status: "INVALID" })).status).toBe(400);
  expect((await patch({ expectedVersion: 1, rounds: body.rounds.slice(0, 1) })).status).toBe(200);
  const revised = await (await handleF45Get(new Request(url), saved.id, deps)).json();
  expect(revised.duplicateWarningCnt).toBe(0);
  expect(revised.result.history[0]).toMatchObject({ version: 1, reason: "Requested follow-up", duplicateCount: saved.duplicateWarningCnt });
  expect((await create("second")).status).toBe(201);
  const first = await (await handleF45List(new Request(url + "?limit=1"), deps)).json();
  expect(first.next).toBe(saved.id);
});

it("keeps previous rounds out of new inputs and compares only across active rounds", async () => {
  const { analyzeLoopNarrative } = await import("./f45-loop-narrative");
  const old = { roundNumber: 1, interviewerName: "Amy", storyId: "launch", storySummary: "Shipped the new client", metricsUsed: ["4 days"] };
  const result = analyzeLoopNarrative({ loopKey: "client", rounds: [{ ...old, storyId: "LAUNCH", roundNumber: 2 }],
    candidateStoryBank: [{ storyId: "backup", storySummary: "Designed disaster recovery", tags: [] }] }, false, [old]);
  expect(result.totalEntries).toBe(1);
  expect(result.comparedEntries).toBe(1);
  expect(result.duplicateWarningCnt).toBe(1);
  expect(result.bridge).toContain("backup");
  expect(result.reusedMetrics).toEqual(["4 days"]);
  expect(result.timeline?.[0].fromHistory).toBe(true);
});

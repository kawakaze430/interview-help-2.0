import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { StoryAntiRepetitionGuardRow } from "@/lib/prod/batch11-repositories";
import {
  evaluateStoryAntiRepetition,
  F52_EVENT_TYPE,
  handleF52Create,
  handleF52Delete,
  handleF52Get,
  handleF52List,
  handleF52Patch,
  handleF52Stream,
} from "@/lib/prod/f52-story-anti-repetition";

const TEST_HMAC = new Uint8Array(32).fill(52);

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
  StoryAntiRepetitionGuardRow,
  { readonly maxCosinePct: number; readonly nudgeTriggered: boolean }
> {
  const store = new Map<string, StoryAntiRepetitionGuardRow>();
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
      input: CreateStateInput & { readonly maxCosinePct: number; readonly nudgeTriggered: boolean },
    ) {
      const row: StoryAntiRepetitionGuardRow = {
        id: `f52-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        maxCosinePct: input.maxCosinePct,
        nudgeTriggered: input.nudgeTriggered,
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
      input: UpdateStateInput & { readonly maxCosinePct?: number; readonly nudgeTriggered?: boolean },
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
      const next: StoryAntiRepetitionGuardRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        maxCosinePct: input.maxCosinePct ?? row.maxCosinePct,
        nudgeTriggered: input.nudgeTriggered ?? row.nudgeTriggered,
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

const REPEATING_PAYLOAD = {
  loopId: "loop-staff-eng-2026",
  liveSnippet:
    "When our payment gateway experienced cascading timeouts during peak traffic, I redesigned the retry queue with exponential backoff and circuit breakers to cut error rates significantly.",
  loggedStories: [
    {
      storyId: "story-1",
      roundLabel: "Hiring Manager",
      summary:
        "During peak traffic our payment gateway experienced cascading timeouts, so I redesigned the retry queue with exponential backoff and circuit breakers to cut error rates.",
    },
    {
      storyId: "story-2",
      roundLabel: "System Design",
      summary:
        "Led multi-region database migration from single primary Postgres to sharded CockroachDB with zero downtime cutover.",
    },
  ],
  simulateDegraded: false,
};

const DISTINCT_PAYLOAD = {
  loopId: "loop-staff-eng-2026",
  liveSnippet:
    "I partnered with product leadership to resolve a sharp roadmap disagreement over mobile offline sync priorities by facilitating a weighted scoring workshop.",
  loggedStories: REPEATING_PAYLOAD.loggedStories,
  simulateDegraded: false,
};

describe("R06-F52 Live Story Anti-Repetition Guard", () => {
  it("triggers silent gentle pivot nudge when cosine > 0.82 and stays clear when < 0.82 within <800ms SLA", () => {
    const repeated = evaluateStoryAntiRepetition(REPEATING_PAYLOAD, false, 12);
    expect(repeated.maxCosine).toBeGreaterThan(0.82);
    expect(repeated.maxCosinePct).toBeGreaterThan(82);
    expect(repeated.nudgeTriggered).toBe(true);
    expect(repeated.matchedStory?.storyId).toBe("story-1");
    expect(repeated.pivotAngleSuggestion).toBeTruthy();
    expect(repeated.silentNudgeMessage).toContain("story-1");
    expect(repeated.alertWithinSla).toBe(true);

    const fresh = evaluateStoryAntiRepetition(DISTINCT_PAYLOAD, false, 10);
    expect(fresh.maxCosine).toBeLessThan(0.82);
    expect(fresh.nudgeTriggered).toBe(false);
    expect(fresh.matchedStory).toBeNull();
    expect(fresh.pivotAngleSuggestion).toBeNull();
    expect(fresh.alertWithinSla).toBe(true);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF52List(
      new Request("https://app.test/api/v2/prod/story-anti-repetition"),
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

    const forbidden = await handleF52Create(
      new Request("https://app.test/api/v2/prod/story-anti-repetition", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(REPEATING_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF52Create(
      new Request("https://app.test/api/v2/prod/story-anti-repetition", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ liveSnippet: "short", loggedStories: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF52Create(
      new Request("https://app.test/api/v2/prod/story-anti-repetition", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f52" },
        body: JSON.stringify(REPEATING_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      version: number;
      nudgeTriggered: boolean;
      maxCosinePct: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("NUDGE_TRIGGERED");
    expect(createdJson.nudgeTriggered).toBe(true);
    expect(createdJson.maxCosinePct).toBeGreaterThan(82);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F52_EVENT_TYPE);

    const replay = await handleF52Create(
      new Request("https://app.test/api/v2/prod/story-anti-repetition", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f52" },
        body: JSON.stringify(REPEATING_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF52Create(
      new Request("https://app.test/api/v2/prod/story-anti-repetition", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f52" },
        body: JSON.stringify(DISTINCT_PAYLOAD),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const okPatch = await handleF52Patch(
      new Request(`https://app.test/api/v2/prod/story-anti-repetition/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "PIVOTED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(okPatch.status).toBe(200);

    const badVer = await handleF52Patch(
      new Request(`https://app.test/api/v2/prod/story-anti-repetition/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "ACKNOWLEDGED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF52Stream(
      new Request(`https://app.test/api/v2/prod/story-anti-repetition/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF52Get(
      new Request(`https://app.test/api/v2/prod/story-anti-repetition/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF52Delete(
      new Request(`https://app.test/api/v2/prod/story-anti-repetition/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF52Create(
      new Request("https://app.test/api/v2/prod/story-anti-repetition", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f52" },
        body: JSON.stringify(DISTINCT_PAYLOAD),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded <500ms fallback", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF52Create(
      new Request("https://app.test/api/v2/prod/story-anti-repetition", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...REPEATING_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      latencyMs: number;
      result: { alertWithinSla: boolean };
    };
    expect(json.status).toBe("DEGRADED_CACHE");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);
    expect(json.result.alertWithinSla).toBe(true);

    const limited = await handleF52Create(
      new Request("https://app.test/api/v2/prod/story-anti-repetition", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(DISTINCT_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

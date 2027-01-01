import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { WeakSpotScheduleRow } from "@/lib/prod/batch12-repositories";
import {
  computeWeakSpotSchedule,
  F56_DAILY_QUEUE_BUDGET_MINUTES,
  F56_EVENT_TYPE,
  F56_MIN_EASINESS_FACTOR,
  handleF56Create,
  handleF56Delete,
  handleF56Get,
  handleF56List,
  handleF56Patch,
  handleF56Stream,
} from "@/lib/prod/f56-weak-spot-scheduler";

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
  WeakSpotScheduleRow,
  { readonly autoRequeuedCount: number; readonly totalDrillsCount: number }
> {
  const store = new Map<string, WeakSpotScheduleRow>();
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
      input: CreateStateInput & { readonly autoRequeuedCount: number; readonly totalDrillsCount: number },
    ) {
      const row: WeakSpotScheduleRow = {
        id: `f56-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        autoRequeuedCount: input.autoRequeuedCount,
        totalDrillsCount: input.totalDrillsCount,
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
      input: UpdateStateInput & { readonly autoRequeuedCount?: number; readonly totalDrillsCount?: number },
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
      const next: WeakSpotScheduleRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        autoRequeuedCount: input.autoRequeuedCount ?? row.autoRequeuedCount,
        totalDrillsCount: input.totalDrillsCount ?? row.totalDrillsCount,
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
  interviewDateIso: "2026-12-28T16:00:00.000Z",
  drills: [
    {
      conceptId: "concept-sharding",
      title: "Consistent Hashing & Sharding",
      scorePct: 55,
      previousEasiness: 1.35,
      previousIntervalDays: 6,
      repetitions: 2,
      estimatedMinutes: 4,
    },
    {
      conceptId: "concept-star-conflict",
      title: "STAR Story: Cross-Team Conflict",
      scorePct: 68,
      previousEasiness: 2.5,
      previousIntervalDays: 1,
      repetitions: 1,
      estimatedMinutes: 3,
    },
    {
      conceptId: "concept-raft",
      title: "Raft Leader Election",
      scorePct: 88,
      previousEasiness: 2.5,
      previousIntervalDays: 6,
      repetitions: 2,
      estimatedMinutes: 4,
    },
    {
      conceptId: "concept-http-cache",
      title: "HTTP Caching Semantics",
      scorePct: 70,
      previousEasiness: 2.5,
      previousIntervalDays: 0,
      repetitions: 0,
      estimatedMinutes: 3,
    },
  ],
  simulateDegraded: false,
};

describe("R06-F56 Spaced-Repetition Weak-Spot Scheduler", () => {
  it("computes SM-2 decay, floors easiness at 1.3, auto-requeues <70% drills, and packs 10-min daily queue", () => {
    const nowMs = Date.parse("2026-12-19T10:00:00.000Z");
    const res = computeWeakSpotSchedule(VALID_PAYLOAD, false, nowMs);

    expect(res.totalDrillsCount).toBe(4);
    expect(res.autoRequeuedCount).toBe(2);
    expect(res.scheduleSnapshotSha256).toHaveLength(64);
    expect(res.dailyMicroDrillQueue.budgetMinutes).toBe(F56_DAILY_QUEUE_BUDGET_MINUTES);
    expect(res.dailyMicroDrillQueue.totalMinutes).toBeLessThanOrEqual(
      F56_DAILY_QUEUE_BUDGET_MINUTES,
    );

    const sharding = res.scheduledDrills.find((d) => d.conceptId === "concept-sharding");
    expect(sharding).toBeDefined();
    expect(sharding?.autoRequeued).toBe(true);
    expect(sharding?.intervalDays).toBe(1);
    expect(sharding?.repetitions).toBe(0);
    expect(sharding?.easinessFactor).toBeGreaterThanOrEqual(F56_MIN_EASINESS_FACTOR);
    expect(Date.parse(sharding!.nextReviewAt)).toBeLessThan(
      Date.parse(VALID_PAYLOAD.interviewDateIso),
    );

    const raft = res.scheduledDrills.find((d) => d.conceptId === "concept-raft");
    expect(raft?.autoRequeued).toBe(false);
    expect(raft?.repetitions).toBe(3);
    expect(raft?.intervalDays).toBeGreaterThan(6);

    const cache = res.scheduledDrills.find((d) => d.conceptId === "concept-http-cache");
    expect(cache?.autoRequeued).toBe(false);
    expect(cache?.repetitions).toBe(1);
    expect(cache?.intervalDays).toBe(1);
  });

  it("enforces fail-closed auth 401/403 and Zod 400 validation", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF56List(
      new Request("https://app.test/api/v2/prod/weak-spot-scheduler"),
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

    const forbidden = await handleF56Create(
      new Request("https://app.test/api/v2/prod/weak-spot-scheduler", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF56Create(
      new Request("https://app.test/api/v2/prod/weak-spot-scheduler", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ interviewDateIso: "not-a-date", drills: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, CloudEvents 1.0, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF56Create(
      new Request("https://app.test/api/v2/prod/weak-spot-scheduler", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f56" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      autoRequeuedCount: number;
      totalDrillsCount: number;
      status: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.autoRequeuedCount).toBe(2);
    expect(createdJson.totalDrillsCount).toBe(4);
    expect(createdJson.status).toBe("REQUEUE_ACTIVE");
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F56_EVENT_TYPE);

    const replay = await handleF56Create(
      new Request("https://app.test/api/v2/prod/weak-spot-scheduler", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f56" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF56Create(
      new Request("https://app.test/api/v2/prod/weak-spot-scheduler", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f56" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          interviewDateIso: "2027-01-05T16:00:00.000Z",
        }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const okPatch = await handleF56Patch(
      new Request(`https://app.test/api/v2/prod/weak-spot-scheduler/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "MASTERED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(okPatch.status).toBe(200);

    const badVer = await handleF56Patch(
      new Request(`https://app.test/api/v2/prod/weak-spot-scheduler/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "SCHEDULED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF56Stream(
      new Request(`https://app.test/api/v2/prod/weak-spot-scheduler/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF56Get(
      new Request(`https://app.test/api/v2/prod/weak-spot-scheduler/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF56Delete(
      new Request(`https://app.test/api/v2/prod/weak-spot-scheduler/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF56Create(
      new Request("https://app.test/api/v2/prod/weak-spot-scheduler", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f56" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          interviewDateIso: "2027-02-01T16:00:00.000Z",
        }),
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

    const startMs = performance.now();
    const first = await handleF56Create(
      new Request("https://app.test/api/v2/prod/weak-spot-scheduler", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: false }),
      }),
      deps,
    );
    const elapsedMs = performance.now() - startMs;
    expect(first.status).toBe(201);
    expect(elapsedMs).toBeLessThan(500);

    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF56Create(
      new Request("https://app.test/api/v2/prod/weak-spot-scheduler", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

it("pins interval calculations to the attempt and bounds all reviews by the interview", () => {
  const attempt = { ...VALID_PAYLOAD.drills[0], reviewedAt: "2026-12-28T14:00:00.000Z", scorePct: 69 };
  const plan = computeWeakSpotSchedule({ ...VALID_PAYLOAD, drills: [attempt] }, false);
  expect(plan.scheduledDrills[0].nextReviewAt).toBe("2026-12-28T15:00:00.000Z");
  expect(plan.scheduledDrills[0].repetitions).toBe(0);
  expect(plan.dailyMicroDrillQueue.totalMinutes).toBeLessThanOrEqual(10);
});

it("preserves a local review hour over daylight changes and checks snooze ordering", async () => {
  const { practiceDay, CreateWeakSpotScheduleSchema } = await import("./f56-weak-spot-scheduler");
  const zone = "America/New_York";
  expect(new Date(practiceDay(Date.parse("2026-03-07T15:00:00Z"), 1, zone)).toISOString()).toBe("2026-03-08T14:00:00.000Z");
  expect(new Date(practiceDay(Date.parse("2026-10-31T14:00:00Z"), 1, zone)).toISOString()).toBe("2026-11-01T15:00:00.000Z");
  expect(CreateWeakSpotScheduleSchema.safeParse({ ...VALID_PAYLOAD, timeZone: zone }).success).toBe(true);
  expect(CreateWeakSpotScheduleSchema.safeParse({ ...VALID_PAYLOAD, timeZone: "unknown/zone" }).success).toBe(false);
  expect(CreateWeakSpotScheduleSchema.safeParse({ ...VALID_PAYLOAD, drills: [{ ...VALID_PAYLOAD.drills[0], snoozeUntil: VALID_PAYLOAD.interviewDateIso }] }).success).toBe(false);
});

it("does not move an urgent review before the current time or an explicit deferral", async () => {
  const { CreateWeakSpotScheduleSchema } = await import("./f56-weak-spot-scheduler");
  const drill = VALID_PAYLOAD.drills[0];
  const interviewDateIso = "2030-03-11T12:00:00.000Z";
  const now = Date.parse("2030-03-11T11:30:00.000Z");
  const draft = { ...VALID_PAYLOAD, interviewDateIso, drills: [drill] };
  expect(computeWeakSpotSchedule(draft, false, now).scheduledDrills[0].nextReviewAt).toBe(new Date(now).toISOString());
  const snoozeUntil = "2030-03-11T11:45:00.000Z";
  const deferred = computeWeakSpotSchedule({ ...draft, drills: [{ ...drill, snoozeUntil }] }, false, now);
  expect(deferred.scheduledDrills[0].nextReviewAt).toBe(snoozeUntil);
  expect(CreateWeakSpotScheduleSchema.safeParse({ ...draft, drills: [{ ...drill, reviewedAt: interviewDateIso }] }).success).toBe(false);
});

it("allocates separate local days without overlaps, exceeding ten minutes, or undoing a deferral", () => {
  const now = Date.parse("2035-03-01T10:00:00Z");
  const drill = { ...VALID_PAYLOAD.drills[0], estimatedMinutes: 5 };
  const plan = computeWeakSpotSchedule({
    interviewDateIso: "2035-03-06T10:00:00Z", timeZone: "UTC", simulateDegraded: false,
    drills: [{ ...drill, conceptId: "a" }, { ...drill, conceptId: "b" }, { ...drill, conceptId: "c" },
      { ...drill, conceptId: "d", scorePct: 5, snoozeUntil: "2035-03-05T15:00:00Z" }],
  }, false, now);
  expect(plan.dailyMicroDrillQueue.drills.map(d => d.conceptId)).toEqual(["a", "b"]);
  expect(plan.reviewDays?.map(d => d.totalMinutes)).toEqual([10, 5, 5]);
  expect(plan.reviewDays?.flatMap(d => d.drills.map(t => t.nextReviewAt))).toEqual([
    "2035-03-02T10:00:00.000Z", "2035-03-02T10:05:00.000Z",
    "2035-03-03T10:00:00.000Z", "2035-03-05T15:00:00.000Z",
  ]);
  expect(plan.unscheduledIds).toEqual([]);
});

it("does not invent a review slot when the drill cannot finish before the interview", () => {
  const drill = { ...VALID_PAYLOAD.drills[0], estimatedMinutes: 10 };
  const result = computeWeakSpotSchedule({ ...VALID_PAYLOAD, drills: [drill] }, false, Date.parse(VALID_PAYLOAD.interviewDateIso) - 300000);
  expect(result.reviewDays).toEqual([]);
  expect(result.unscheduledIds).toEqual([drill.conceptId]);
  expect(result.dailyMicroDrillQueue.drills).toEqual([]);
});

it("deduplicates the latest valid score and clears recovered cases at the threshold", async () => {
  const { missedCases } = await import("./f56-case-reviews");
  const updatedAt = new Date("2035-02-20T14:00:00Z");
  const row = (caseId: string, rubricScorePct: number) => ({
    updatedAt, resultJson: { selectedCase: { caseId, title: "Practice" }, rubricScorePct, privateText: "not copied" },
  });
  const topics = missedCases([{ updatedAt, resultJson: null }, row("a", 70), row("b", 69), row("b", 40), row("a", 20)]);
  expect(topics).toHaveLength(1);
  expect(topics[0]).toMatchObject({ conceptId: "case:b", scorePct: 69, reviewedAt: updatedAt.toISOString() });
  expect(JSON.stringify(topics)).not.toContain("not copied");
});

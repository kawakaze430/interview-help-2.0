import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { AdaptivePrepPlanRow } from "@/lib/prod/batch14-repositories";
import {
  generateAdaptivePrepPlan,
  handleF67Create,
  handleF67Delete,
  handleF67Get,
  handleF67List,
  handleF67Patch,
  handleF67Stream,
} from "@/lib/prod/f67-adaptive-prep-planner";

const TEST_HMAC = crypto.getRandomValues(new Uint8Array(32));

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
  AdaptivePrepPlanRow,
  { readonly horizonDays: number; readonly scheduledDaysCount: number }
> {
  const store = new Map<string, AdaptivePrepPlanRow>();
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
      input: CreateStateInput & { readonly horizonDays: number; readonly scheduledDaysCount: number },
    ) {
      const row: AdaptivePrepPlanRow = {
        id: `f67-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        horizonDays: input.horizonDays,
        scheduledDaysCount: input.scheduledDaysCount,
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
      input: UpdateStateInput & { readonly horizonDays?: number; readonly scheduledDaysCount?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: AdaptivePrepPlanRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        horizonDays: input.horizonDays ?? row.horizonDays,
        scheduledDaysCount: input.scheduledDaysCount ?? row.scheduledDaysCount,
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
  targetRole: "Staff Backend Engineer",
  horizonDays: 14 as const,
  interviewDateIso: "2027-02-01T00:00:00Z",
  dailyMinutesBudget: 60,
  skippedDayIndices: [3, 7],
  gaps: [
    { topic: "Distributed Consensus", severity: "HIGH" as const, estimatedMinutes: 50 },
    { topic: "SQL Query Plans", severity: "MEDIUM" as const, estimatedMinutes: 40 },
  ],
  simulateDegraded: false,
};

describe("R06-F67 Adaptive 7/14/30-Day Loop Prep Planner", () => {
  it("generates a rebalanced schedule under <3s SLA prioritizing HIGH severity gaps", () => {
    const res = generateAdaptivePrepPlan(VALID_PAYLOAD, false);
    expect(res.within3sSla).toBe(true);
    expect(res.scheduledDaysCount).toBe(12);
    expect(res.rebalancedDaysCount).toBe(2);
    expect(res.schedule[0]?.focusTopic).toBe("Distributed Consensus");
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF67List(new Request("https://app.test/api/v2/prod/adaptive-prep-planner"), {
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

    const forbidden = await handleF67Create(
      new Request("https://app.test/api/v2/prod/adaptive-prep-planner", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF67Create(
      new Request("https://app.test/api/v2/prod/adaptive-prep-planner", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetRole: "SWE", horizonDays: 10, gaps: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF67Create(
      new Request("https://app.test/api/v2/prod/adaptive-prep-planner", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f67" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      scheduledDaysCount: number;
      event: { specversion: string };
    };
    expect(createdJson.status).toBe("REBALANCED");
    expect(createdJson.scheduledDaysCount).toBe(12);
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF67Create(
      new Request("https://app.test/api/v2/prod/adaptive-prep-planner", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f67" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF67Create(
      new Request("https://app.test/api/v2/prod/adaptive-prep-planner", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f67" },
        body: JSON.stringify({ ...VALID_PAYLOAD, horizonDays: 30 }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF67Patch(
      new Request(`https://app.test/api/v2/prod/adaptive-prep-planner/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "COMPLETED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF67Stream(
      new Request(`https://app.test/api/v2/prod/adaptive-prep-planner/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF67Get(
      new Request(`https://app.test/api/v2/prod/adaptive-prep-planner/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF67Delete(
      new Request(`https://app.test/api/v2/prod/adaptive-prep-planner/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF67Create(
      new Request("https://app.test/api/v2/prod/adaptive-prep-planner", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f67" },
        body: JSON.stringify({ ...VALID_PAYLOAD, horizonDays: 7 }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    resilience.setDegraded("tenant-a", true);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF67Create(
      new Request("https://app.test/api/v2/prod/adaptive-prep-planner", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: false }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF67Create(
      new Request("https://app.test/api/v2/prod/adaptive-prep-planner", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

it("preserves completed work while filling available slots after a missed day", () => {
  const r = generateAdaptivePrepPlan({ ...VALID_PAYLOAD, skippedDayIndices: [1, 3], completed: [
    { dayNumber: 2, focusTopic: "Earlier milestone", allocatedMinutes: 27 },
  ] }, false);
  expect(r.schedule[0]).toMatchObject({ dayNumber: 2, focusTopic: "Earlier milestone", allocatedMinutes: 27 });
  expect(r.schedule[1].dayNumber).toBe(4);
  expect(r.schedule.at(-1)!.dateIso < VALID_PAYLOAD.interviewDateIso).toBe(true);
});

it("rejects impossible calendars and overlapping completion claims", async () => {
  const { CreateAdaptivePrepPlanSchema } = await import("./f67-adaptive-prep-planner");
  expect(CreateAdaptivePrepPlanSchema.safeParse({ ...VALID_PAYLOAD, horizonDays: 7, skippedDayIndices: [1, 2, 3, 4, 5, 6, 7] }).success).toBe(false);
  expect(CreateAdaptivePrepPlanSchema.safeParse({ ...VALID_PAYLOAD, completed: [
    { dayNumber: 3, focusTopic: "Locks", allocatedMinutes: 30 },
  ] }).success).toBe(false);
  expect(CreateAdaptivePrepPlanSchema.safeParse({ ...VALID_PAYLOAD, skippedDayIndices: [15] }).success).toBe(false);
});

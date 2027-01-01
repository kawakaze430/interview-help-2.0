import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CompNegotiationRoleplayRow } from "@/lib/prod/batch11-repositories";
import {
  F54_EVENT_TYPE,
  handleF54Create,
  handleF54Delete,
  handleF54Get,
  handleF54List,
  handleF54Patch,
  handleF54Stream,
  simulateCompNegotiation,
} from "@/lib/prod/f54-comp-negotiation";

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
  CompNegotiationRoleplayRow,
  { readonly scenarioCount: number; readonly targetTotalCompUsd: number }
> {
  const store = new Map<string, CompNegotiationRoleplayRow>();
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
        readonly scenarioCount: number;
        readonly targetTotalCompUsd: number;
      },
    ) {
      const row: CompNegotiationRoleplayRow = {
        id: `f54-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        scenarioCount: input.scenarioCount,
        targetTotalCompUsd: input.targetTotalCompUsd,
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
        readonly scenarioCount?: number;
        readonly targetTotalCompUsd?: number;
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
      const next: CompNegotiationRoleplayRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        scenarioCount: input.scenarioCount ?? row.scenarioCount,
        targetTotalCompUsd: input.targetTotalCompUsd ?? row.targetTotalCompUsd,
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
  companyName: "Stripe",
  roleTitle: "Staff Software Engineer",
  baseOfferUsd: 210_000,
  equityAnnualUsd: 120_000,
  signOnUsd: 30_000,
  targetTotalCompUsd: 420_000,
  competingOfferUsd: 390_000,
  explodingDeadlineHours: 72,
  simulateDegraded: false,
};

describe("R06-F54 Offer & Comp Negotiation Roleplay", () => {
  it("simulates 5 realistic recruiter pushback scenarios with BATNA delta and counter-scripts", () => {
    const res = simulateCompNegotiation(VALID_PAYLOAD, false, 12);
    expect(res.scenarios).toHaveLength(5);
    expect(res.scenarioCount).toBe(5);
    expect(res.scenarios.map((s) => s.scenarioId)).toEqual([
      "band_cap",
      "equity_refresh_promise",
      "exploding_deadline",
      "competing_offer_proof",
      "sign_on_bridge",
    ]);
    for (const scenario of res.scenarios) {
      expect(scenario.recruiterObjection.length).toBeGreaterThan(20);
      expect(scenario.batnaLeverageGuidance.length).toBeGreaterThan(20);
      expect(scenario.candidateCounterScript.length).toBeGreaterThan(20);
    }
    expect(res.yearOneTotalCompUsd).toBe(360_000);
    expect(res.batnaDeltaUsd).toBe(-30_000);
    expect(res.anchorGapUsd).toBe(60_000);
    expect(res.leverageState).toBe("MODERATE_BATNA");
    expect(res.withinDegradedSla).toBe(true);
    expect(res.scenarioManifestSha256).toHaveLength(64);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF54List(
      new Request("https://app.test/api/v2/prod/comp-negotiation"),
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

    const forbidden = await handleF54Create(
      new Request("https://app.test/api/v2/prod/comp-negotiation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const badBody = await handleF54Create(
      new Request("https://app.test/api/v2/prod/comp-negotiation", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, baseOfferUsd: -100 }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(badBody.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF54Create(
      new Request("https://app.test/api/v2/prod/comp-negotiation", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f54" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      scenarioCount: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.scenarioCount).toBe(5);
    expect(createdJson.auditChecksum).toHaveLength(64);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F54_EVENT_TYPE);

    const replay = await handleF54Create(
      new Request("https://app.test/api/v2/prod/comp-negotiation", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f54" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF54Create(
      new Request("https://app.test/api/v2/prod/comp-negotiation", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f54" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetTotalCompUsd: 500_000 }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF54Patch(
      new Request(`https://app.test/api/v2/prod/comp-negotiation/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "COUNTER_SENT" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF54Patch(
      new Request(`https://app.test/api/v2/prod/comp-negotiation/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "COUNTER_SENT" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("COUNTER_SENT");

    const stream = await handleF54Stream(
      new Request(`https://app.test/api/v2/prod/comp-negotiation/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await stream.text();
    expect(sseText).toContain(F54_EVENT_TYPE);

    const idor = await handleF54Get(
      new Request(`https://app.test/api/v2/prod/comp-negotiation/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF54Delete(
      new Request(`https://app.test/api/v2/prod/comp-negotiation/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF54Create(
      new Request("https://app.test/api/v2/prod/comp-negotiation", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f54" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetTotalCompUsd: 450_000 }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded < 500ms fallback with all 5 scenarios", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    resilience.setDegraded("tenant-a", true);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF54Create(
      new Request("https://app.test/api/v2/prod/comp-negotiation", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f54-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: false }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      scenarioCount: number;
      latencyMs: number;
    };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.scenarioCount).toBe(5);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF54Create(
      new Request("https://app.test/api/v2/prod/comp-negotiation", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f54-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

it("keeps counters above the floor without inventing another offer", () => {
  const r = simulateCompNegotiation({ ...VALID_PAYLOAD, floorUsd: 455000, competingOfferUsd: 0, replies: { band_cap: "Can we explore a grant?" } }, false, 1);
  expect(r.batnaUsd).toBe(0);
  expect(r.belowFloor).toBe(true);
  expect(r.recommendedCounter.totalCompYearOneUsd).toBe(455000);
  expect(r.unanswered).toHaveLength(4);
});

it("requires USD amounts and avoids asking to close a zero gap", async () => {
  const { CreateCompNegotiationSchema } = await import("./f54-comp-negotiation");
  expect(CreateCompNegotiationSchema.safeParse({ ...VALID_PAYLOAD, currency: "EUR" }).success).toBe(false);
  const result = simulateCompNegotiation({ ...VALID_PAYLOAD, targetTotalCompUsd: 340000, explodingDeadlineHours: 24 }, false, 1);
  expect(result.scenarios[0].candidateCounterScript).toContain("meets my target");
  expect(result.scenarios[2].recruiterObjection).toContain("24 hours");
});

describe("negotiation turns", () => {
  it("replays the trade-offs without exceeding the budget or extending twice", async () => {
    const { negotiate } = await import("./f54-comp-negotiation");
    const ask = { askUsd: 420000, message: "Can we adjust the terms?" };
    const session = negotiate({ ...VALID_PAYLOAD, exchanges: [
      { ...ask, scenario: "band_cap" }, { ...ask, scenario: "competing_offer_proof" },
      { ...ask, scenario: "sign_on_bridge" }, { ...ask, scenario: "equity_refresh_promise" },
      { ...ask, scenario: "exploding_deadline" }, { ...ask, scenario: "exploding_deadline" },
    ], decision: "ACCEPTED" });
    expect(session.history.map(t => t.revisedUsd)).toEqual([374400, 390000, 396000, 396000, 396000, 396000]);
    expect(session).toMatchObject({ offerUsd: 396000, hours: 120, outcome: "ACCEPTED" });
    expect(negotiate({ ...VALID_PAYLOAD, exchanges: [{ ...ask, scenario: "equity_refresh_promise" }] }).offerUsd).toBe(383400);
  });

  it("rejects unsupported claims, excessive rounds and decisions below the floor", async () => {
    const { CreateCompNegotiationSchema: schema } = await import("./f54-comp-negotiation");
    const turn = { scenario: "competing_offer_proof", askUsd: 400000, message: "Match my competing offer?" };
    for (const patch of [
      { decision: "ACCEPTED", floorUsd: 400000 }, { exchanges: [turn], competingOfferUsd: 0 },
      { exchanges: [turn], floorUsd: 410000 }, { exchanges: Array(11).fill(turn) },
    ]) expect(schema.safeParse({ ...VALID_PAYLOAD, ...patch }).success).toBe(false);
  });
});

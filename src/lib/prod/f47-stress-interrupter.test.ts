import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { StressInterrupterSimRow } from "@/lib/prod/batch10-repositories";
import {
  evaluateStressInterrupter,
  F47_EVENT_TYPE,
  F47_MAX_TRIGGER_LATENCY_MS,
  handleF47Create,
  handleF47Delete,
  handleF47Get,
  handleF47List,
  handleF47Patch,
  handleF47Stream,
} from "@/lib/prod/f47-stress-interrupter";

const TEST_HMAC = new Uint8Array(32).fill(47);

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
  StressInterrupterSimRow,
  { readonly toneProfile: string; readonly interruptionCount: number }
> {
  const store = new Map<string, StressInterrupterSimRow>();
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
      input: CreateStateInput & { readonly toneProfile: string; readonly interruptionCount: number },
    ) {
      const row: StressInterrupterSimRow = {
        id: `f47-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        toneProfile: input.toneProfile,
        interruptionCount: input.interruptionCount,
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
      input: UpdateStateInput & { readonly toneProfile?: string; readonly interruptionCount?: number },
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
      const next: StressInterrupterSimRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        toneProfile: input.toneProfile ?? row.toneProfile,
        interruptionCount: input.interruptionCount ?? row.interruptionCount,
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
  toneProfile: "adversarial_bar_raiser" as const,
  interruptionFrequencyPerMin: 2,
  turns: [
    {
      text: "We reduced p99 latency from 420ms to 115ms by adding bounded read-through caching and backpressure queues.",
      durationSec: 65,
      recoveredComposure: true,
    },
    {
      text: "I paused when challenged on cache invalidation and outlined our versioned key strategy.",
      durationSec: 45,
      recoveredComposure: true,
    },
    {
      text: "Under pressure I rushed past the rollback criteria before circling back.",
      durationSec: 30,
      recoveredComposure: false,
    },
  ],
  simulateDegraded: false,
};

describe("R06-F47 Stress-Inoculation Interrupter Sim", () => {
  it("schedules barge-in cues within <300ms SLA and computes composure recovery feedback", () => {
    const res = evaluateStressInterrupter(VALID_PAYLOAD, false);
    expect(res.interruptionCount).toBeGreaterThanOrEqual(3);
    expect(res.bargeInCues.length).toBe(res.interruptionCount);
    expect(res.maxTriggerLatencyMs).toBeLessThanOrEqual(F47_MAX_TRIGGER_LATENCY_MS);
    expect(res.triggerSlaCompliant).toBe(true);
    expect(res.recoveredTurns).toBe(2);
    expect(res.totalTurns).toBe(3);
    expect(res.composureRecoveryScorePct).toBeGreaterThan(50);
    expect(res.composureRecoveryScorePct).toBeLessThanOrEqual(100);
    expect(res.stressInoculationFeedback.length).toBeGreaterThanOrEqual(2);
    expect(res.degradedFallbackUsed).toBe(false);

    const skeptical = evaluateStressInterrupter(
      { ...VALID_PAYLOAD, toneProfile: "skeptical" },
      false,
    );
    expect(skeptical.triggerSlaCompliant).toBe(true);

    const pressured = evaluateStressInterrupter(
      { ...VALID_PAYLOAD, toneProfile: "time_pressured" },
      false,
    );
    expect(pressured.triggerSlaCompliant).toBe(true);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF47List(
      new Request("https://app.test/api/v2/prod/stress-interrupter"),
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

    const forbidden = await handleF47Create(
      new Request("https://app.test/api/v2/prod/stress-interrupter", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF47Create(
      new Request("https://app.test/api/v2/prod/stress-interrupter", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ toneProfile: "invalid_tone", turns: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);

    const badJson = await handleF47Create(
      new Request("https://app.test/api/v2/prod/stress-interrupter", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{bad-json",
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(badJson.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
    };

    const created = await handleF47Create(
      new Request("https://app.test/api/v2/prod/stress-interrupter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f47" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      version: number;
      interruptionCount: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.interruptionCount).toBeGreaterThanOrEqual(3);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F47_EVENT_TYPE);

    const replay = await handleF47Create(
      new Request("https://app.test/api/v2/prod/stress-interrupter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f47" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF47Create(
      new Request("https://app.test/api/v2/prod/stress-interrupter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f47" },
        body: JSON.stringify({ ...VALID_PAYLOAD, toneProfile: "skeptical" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const crossTenantBody = await handleF47Create(
      new Request("https://app.test/api/v2/prod/stress-interrupter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-cross" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetTenantId: "tenant-other" }),
      }),
      deps,
    );
    expect(crossTenantBody.status).toBe(404);

    const badVer = await handleF47Patch(
      new Request(`https://app.test/api/v2/prod/stress-interrupter/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "PAUSED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF47Patch(
      new Request(`https://app.test/api/v2/prod/stress-interrupter/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "PAUSED", toneProfile: "skeptical" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string; toneProfile: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("PAUSED");
    expect(patchedJson.toneProfile).toBe("skeptical");

    const stream = await handleF47Stream(
      new Request(`https://app.test/api/v2/prod/stress-interrupter/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const streamText = await stream.text();
    expect(streamText).toContain(F47_EVENT_TYPE);

    const idor = await handleF47Get(
      new Request(`https://app.test/api/v2/prod/stress-interrupter/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF47Delete(
      new Request(`https://app.test/api/v2/prod/stress-interrupter/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF47Create(
      new Request("https://app.test/api/v2/prod/stress-interrupter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f47" },
        body: JSON.stringify({ ...VALID_PAYLOAD, toneProfile: "time_pressured" }),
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

    const first = await handleF47Create(
      new Request("https://app.test/api/v2/prod/stress-interrupter", {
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
    expect(json.status).toBe("DEGRADED_SAFE_LOCK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF47Create(
      new Request("https://app.test/api/v2/prod/stress-interrupter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

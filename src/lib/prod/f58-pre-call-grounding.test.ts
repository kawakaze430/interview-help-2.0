import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { PreCallGroundingSessionRow } from "@/lib/prod/batch12-repositories";
import {
  buildPreCallGroundingPlan,
  F58_DEFAULT_DURATION_SEC,
  F58_EVENT_TYPE,
  F58_LAUNCH_SLA_MS,
  handleF58Create,
  handleF58Delete,
  handleF58Get,
  handleF58List,
  handleF58Patch,
  handleF58Stream,
} from "@/lib/prod/f58-pre-call-grounding";

const TEST_HMAC = new Uint8Array(32).fill(58);

function makeAuthDeps(role: "owner" | "admin" | "member" | "viewer" = "owner", tenantId = "tenant-a") {
  return {
    getSessionFn: async () => ({
      userId: "user-1",
      role: "user",
      email: "user@example.com",
      persistent: false,
      issuedAt: new Date("2026-12-19T00:00:00Z"),
      expiresAt: new Date("2026-12-26T00:00:00Z"),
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
  PreCallGroundingSessionRow,
  { readonly durationSec: number; readonly calmReadinessPct: number }
> {
  const store = new Map<string, PreCallGroundingSessionRow>();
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
      input: CreateStateInput & { readonly durationSec: number; readonly calmReadinessPct: number },
    ) {
      const row: PreCallGroundingSessionRow = {
        id: `f58-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        durationSec: input.durationSec,
        calmReadinessPct: input.calmReadinessPct,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        deletedAt: null,
        createdAt: new Date("2026-12-19T00:00:00Z"),
        updatedAt: new Date("2026-12-19T00:00:00Z"),
      };
      store.set(row.id, row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & { readonly durationSec?: number; readonly calmReadinessPct?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: PreCallGroundingSessionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        durationSec: input.durationSec ?? row.durationSec,
        calmReadinessPct: input.calmReadinessPct ?? row.calmReadinessPct,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: row.version + 1,
        updatedAt: new Date("2026-12-19T00:01:00Z"),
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
  roleTitle: "Staff Backend Engineer",
  companyName: "Northstar Cloud",
  interviewType: "system_design" as const,
  baselineAnxiety1To10: 6,
  durationSec: 90,
  topWin: "Cut p99 API latency by 48% across multi-region billing traffic.",
  focusArea: "calm pacing and explicit trade-offs",
  notificationsMuted: true,
  fullScreenFocus: true,
  simulateDegraded: false,
};

describe("R06-F58 Pre-Call Anxiety & Grounding Mode", () => {
  it("builds a 90s 4-4-4-4 box-breathing plan with confidence anchor, <1s launch SLA, and zero distractions", () => {
    const res = buildPreCallGroundingPlan(VALID_PAYLOAD, false, 12.4);
    expect(res.durationSec).toBe(F58_DEFAULT_DURATION_SEC);
    expect(res.boxBreathingCadence).toBe("4-4-4-4");
    const totalCycleSec = res.cycles.reduce((sum, cycle) => sum + (cycle.endSec - cycle.startSec), 0);
    expect(totalCycleSec).toBe(90);
    expect(res.cycles.length).toBe(6);
    expect(res.confidenceAnchorStatement).toContain("Staff Backend Engineer");
    expect(res.confidenceAnchorStatement).toContain("Northstar Cloud");
    expect(res.warmupVocalPrompt.length).toBeGreaterThan(20);
    expect(res.launchLatencyMs).toBeLessThan(F58_LAUNCH_SLA_MS);
    expect(res.launchWithinSla).toBe(true);
    expect(res.zeroDistractionsVerified).toBe(true);
    expect(res.sessionDigestSha256).toHaveLength(64);
  });

  it("enforces fail-closed auth 401/403 and Zod 400 validation", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF58List(new Request("https://app.test/api/v2/prod/pre-call-grounding"), {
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

    const forbidden = await handleF58Create(
      new Request("https://app.test/api/v2/prod/pre-call-grounding", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF58Create(
      new Request("https://app.test/api/v2/prod/pre-call-grounding", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ roleTitle: "x", durationSec: 5 }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF58Create(
      new Request("https://app.test/api/v2/prod/pre-call-grounding", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f58" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      durationSec: number;
      version: number;
      latencyMs: number;
      result: { launchWithinSla: boolean; zeroDistractionsVerified: boolean };
      event: { specversion: string; type: string };
    };
    expect(createdJson.durationSec).toBe(90);
    expect(createdJson.result.launchWithinSla).toBe(true);
    expect(createdJson.result.zeroDistractionsVerified).toBe(true);
    expect(createdJson.latencyMs).toBeLessThan(F58_LAUNCH_SLA_MS);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F58_EVENT_TYPE);

    const replay = await handleF58Create(
      new Request("https://app.test/api/v2/prod/pre-call-grounding", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f58" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF58Create(
      new Request("https://app.test/api/v2/prod/pre-call-grounding", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f58" },
        body: JSON.stringify({ ...VALID_PAYLOAD, companyName: "Different Org" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const patched = await handleF58Patch(
      new Request(`https://app.test/api/v2/prod/pre-call-grounding/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "COMPLETED", calmReadinessPct: 95 }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string; calmReadinessPct: number };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("COMPLETED");
    expect(patchedJson.calmReadinessPct).toBe(95);

    const badVer = await handleF58Patch(
      new Request(`https://app.test/api/v2/prod/pre-call-grounding/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "ACTIVE" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF58Stream(
      new Request(`https://app.test/api/v2/prod/pre-call-grounding/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF58Get(
      new Request(`https://app.test/api/v2/prod/pre-call-grounding/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF58Delete(
      new Request(`https://app.test/api/v2/prod/pre-call-grounding/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF58Create(
      new Request("https://app.test/api/v2/prod/pre-call-grounding", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f58" },
        body: JSON.stringify({ ...VALID_PAYLOAD, companyName: "Resurrect Attempt" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded <500ms fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF58Create(
      new Request("https://app.test/api/v2/prod/pre-call-grounding", {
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
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF58Create(
      new Request("https://app.test/api/v2/prod/pre-call-grounding", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

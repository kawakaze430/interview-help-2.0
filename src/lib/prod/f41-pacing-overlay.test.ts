import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { PacingOverlaySessionRow } from "@/lib/prod/batch09-repositories";
import {
  analyzePacingOverlay,
  F41_EVENT_TYPE,
  handleF41Create,
  handleF41Delete,
  handleF41Get,
  handleF41List,
  handleF41Patch,
  handleF41Stream,
  type PacingOverlayResult,
} from "@/lib/prod/f41-pacing-overlay";

const TEST_HMAC = new Uint8Array(32).fill(41);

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
  PacingOverlaySessionRow,
  { readonly wpm: number; readonly monologueAlertCount: number }
> {
  const store = new Map<string, PacingOverlaySessionRow>();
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
      input: CreateStateInput & { readonly wpm: number; readonly monologueAlertCount: number },
    ) {
      const row: PacingOverlaySessionRow = {
        id: `f41-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        wpm: input.wpm,
        monologueAlertCount: input.monologueAlertCount,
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
      input: UpdateStateInput & { readonly wpm?: number; readonly monologueAlertCount?: number },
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
      const next: PacingOverlaySessionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        wpm: input.wpm ?? row.wpm,
        monologueAlertCount: input.monologueAlertCount ?? row.monologueAlertCount,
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

const VALID_CALM_PAYLOAD = {
  sessionLabel: "Consent Call Warmup",
  callMode: "consent_call" as const,
  segments: [
    {
      segmentId: "seg-1",
      speaker: "candidate" as const,
      wordCount: 45,
      durationSec: 20,
      pauseSecAfter: 2,
      fillerCount: 0,
      transcript: "I led the platform migration across three teams.",
    },
    {
      segmentId: "seg-2",
      speaker: "interviewer" as const,
      wordCount: 15,
      durationSec: 8,
      pauseSecAfter: 1,
      fillerCount: 0,
    },
  ],
  simulateDegraded: false,
};

const MONOLOGUE_FILLER_PAYLOAD = {
  sessionLabel: "System Design Drill",
  callMode: "drill" as const,
  segments: [
    {
      segmentId: "seg-m1",
      speaker: "candidate" as const,
      wordCount: 70,
      durationSec: 30,
      pauseSecAfter: 0.5,
      fillerCount: 0,
      transcript: "Um, we should, like, shard the queue and, uh, you know, replicate it.",
    },
    {
      segmentId: "seg-m2",
      speaker: "candidate" as const,
      wordCount: 60,
      durationSec: 25,
      pauseSecAfter: 4,
      fillerCount: 1,
      transcript: "Like, uh, that keeps tail latency predictable.",
    },
  ],
  simulateDegraded: false,
};

describe("R06-F41 Cognitive-Load & Pacing Overlay", () => {
  it("computes WPM, >45s monologue alert, filler-word burst, pacing bands, and <50ms HUD SLA", () => {
    const calm = analyzePacingOverlay(VALID_CALM_PAYLOAD, false);
    expect(calm.wpm).toBe(135);
    expect(calm.pacingBand).toBe("CALM");
    expect(calm.monologueAlertCount).toBe(0);
    expect(calm.fillerBurstDetected).toBe(false);
    expect(calm.hudSlaMet).toBe(true);
    expect(calm.hudUpdateLatencyMs).toBeLessThan(50);

    const warned = analyzePacingOverlay(MONOLOGUE_FILLER_PAYLOAD, false);
    expect(warned.monologueAlertCount).toBe(1);
    expect(warned.flaggedMonologueSegments).toEqual(["seg-m2"]);
    expect(warned.maxContinuousMonologueSec).toBe(55);
    expect(warned.pacingBand).toBe("MONOLOGUE_WARNING");
    expect(warned.fillerBurstDetected).toBe(true);
    expect(warned.fillerBreakdown).toEqual({ um: 1, uh: 2, like: 2, youKnow: 1 });
    expect(warned.totalFillerCount).toBe(6);
    expect(warned.hudSlaMet).toBe(true);

    const rushed = analyzePacingOverlay(
      {
        sessionLabel: "Fast Pitch",
        callMode: "mock_interview",
        segments: [
          {
            segmentId: "seg-r1",
            speaker: "candidate",
            wordCount: 95,
            durationSec: 30,
            pauseSecAfter: 1,
            fillerCount: 0,
          },
        ],
        simulateDegraded: false,
      },
      false,
    );
    expect(rushed.wpm).toBe(190);
    expect(rushed.pacingBand).toBe("RUSHED");

    const slow = analyzePacingOverlay(
      {
        sessionLabel: "Slow Recheck",
        callMode: "drill",
        segments: [
          {
            segmentId: "seg-s1",
            speaker: "candidate",
            wordCount: 20,
            durationSec: 20,
            pauseSecAfter: 2,
            fillerCount: 0,
          },
        ],
        simulateDegraded: false,
      },
      false,
    );
    expect(slow.wpm).toBe(60);
    expect(slow.pacingBand).toBe("SLOW");
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF41List(new Request("https://app.test/api/v2/prod/pacing-overlay"), {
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

    const forbidden = await handleF41Create(
      new Request("https://app.test/api/v2/prod/pacing-overlay", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_CALM_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("member") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF41Create(
      new Request("https://app.test/api/v2/prod/pacing-overlay", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ sessionLabel: "x", segments: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
    };

    const created = await handleF41Create(
      new Request("https://app.test/api/v2/prod/pacing-overlay", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f41" },
        body: JSON.stringify(MONOLOGUE_FILLER_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      monologueAlertCount: number;
      result: PacingOverlayResult;
      event: { specversion: string; type: string };
    };
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F41_EVENT_TYPE);
    expect(createdJson.monologueAlertCount).toBe(1);
    expect(createdJson.result.pacingBand).toBe("MONOLOGUE_WARNING");

    const replay = await handleF41Create(
      new Request("https://app.test/api/v2/prod/pacing-overlay", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f41" },
        body: JSON.stringify(MONOLOGUE_FILLER_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF41Create(
      new Request("https://app.test/api/v2/prod/pacing-overlay", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f41" },
        body: JSON.stringify(VALID_CALM_PAYLOAD),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF41Patch(
      new Request(`https://app.test/api/v2/prod/pacing-overlay/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "PAUSED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF41Patch(
      new Request(`https://app.test/api/v2/prod/pacing-overlay/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "COMPLETED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("COMPLETED");

    const stream = await handleF41Stream(
      new Request(`https://app.test/api/v2/prod/pacing-overlay/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await stream.text();
    expect(sseText).toContain(F41_EVENT_TYPE);

    const idor = await handleF41Get(
      new Request(`https://app.test/api/v2/prod/pacing-overlay/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF41Delete(
      new Request(`https://app.test/api/v2/prod/pacing-overlay/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([2]);

    const resurrect = await handleF41Create(
      new Request("https://app.test/api/v2/prod/pacing-overlay", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f41" },
        body: JSON.stringify(VALID_CALM_PAYLOAD),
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

    const first = await handleF41Create(
      new Request("https://app.test/api/v2/prod/pacing-overlay", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f41-1" },
        body: JSON.stringify({ ...MONOLOGUE_FILLER_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      latencyMs: number;
      result: PacingOverlayResult;
    };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.result.degradedFallbackSlaMet).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF41Create(
      new Request("https://app.test/api/v2/prod/pacing-overlay", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f41-2" },
        body: JSON.stringify(VALID_CALM_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

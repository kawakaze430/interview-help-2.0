import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { AudioMediaSessionRow } from "@/lib/prod/batch06-repositories";
import {
  evaluateMultilingualVoiceSession,
  F29_CONTRACT_ID,
  F29_EVENT_TYPE,
  F29_TTFA_SLA_MS,
  handleF29Create,
  handleF29Delete,
  handleF29Get,
  handleF29List,
  handleF29Patch,
  handleF29Stream,
  routeVoiceCommandIntent,
  segmentSileroVad,
} from "@/lib/prod/f29-multilingual-voice";

const TEST_HMAC = new Uint8Array(32).fill(29);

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
  AudioMediaSessionRow,
  { readonly localeCode: string; readonly ttfaMs: number }
> {
  const store = new Map<string, AudioMediaSessionRow>();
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
        readonly localeCode: string;
        readonly ttfaMs: number;
      },
    ) {
      const row: AudioMediaSessionRow = {
        id: `f29-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        localeCode: input.localeCode,
        ttfaMs: input.ttfaMs,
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
        readonly localeCode?: string;
        readonly ttfaMs?: number;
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
      const next: AudioMediaSessionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        localeCode: input.localeCode ?? row.localeCode,
        ttfaMs: input.ttfaMs ?? row.ttfaMs,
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
  localeCode: "hi-IN" as const,
  text: "Namaste, welcome to your technical interview coaching session.",
  codec: "opus" as const,
  sampleRateHz: 24000 as const,
  chunkDurationMs: 40,
  vadSilenceThresholdMs: 120,
  vadEnergySamples: [0.05, 0.45, 0.72, 0.61, 0.04, 0.03, 0.02, 0.04, 0.58, 0.02],
  voiceCommand: "Please repeat that last question",
  voiceProfile: "neutral-studio",
  simulateDegraded: false,
};

describe("R06-F29 Multilingual TTS & Voice Command Mode", () => {
  it("computes Silero VAD endpointing, PCM/Opus chunk schedule, intent route, manifest digest, and < 220ms TTFA SLA", () => {
    const vad = segmentSileroVad(VALID_PAYLOAD.vadEnergySamples, VALID_PAYLOAD.vadSilenceThresholdMs);
    expect(vad.endpointCount).toBe(1);
    expect(vad.segments.length).toBe(5);

    const intent = routeVoiceCommandIntent("Please repeat that last question");
    expect(intent.intent).toBe("REPEAT_LAST");
    expect(intent.matchedTrigger).toBe("repeat");

    const res = evaluateMultilingualVoiceSession(VALID_PAYLOAD, false);
    expect(res.contractId).toBe(F29_CONTRACT_ID);
    expect(res.localeCode).toBe("hi-IN");
    expect(res.ttfaMs).toBeLessThan(F29_TTFA_SLA_MS);
    expect(res.slaTargetMet).toBe(true);
    expect(res.chunkSchedule.length).toBeGreaterThan(0);
    expect(res.totalChunks).toBeGreaterThan(0);
    expect(res.audioStreamManifestDigest).toMatch(/^[a-f0-9]{64}$/);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF29List(
      new Request("https://app.test/api/v2/prod/multilingual-voice"),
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

    const forbidden = await handleF29Create(
      new Request("https://app.test/api/v2/prod/multilingual-voice", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF29Create(
      new Request("https://app.test/api/v2/prod/multilingual-voice", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ localeCode: "zz-ZZ", text: "" }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF29Create(
      new Request("https://app.test/api/v2/prod/multilingual-voice", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f29" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      version: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F29_EVENT_TYPE);
    expect(createdJson.auditChecksum).toMatch(/^[a-f0-9]{64}$/);

    const replay = await handleF29Create(
      new Request("https://app.test/api/v2/prod/multilingual-voice", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f29" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF29Create(
      new Request("https://app.test/api/v2/prod/multilingual-voice", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f29" },
        body: JSON.stringify({ ...VALID_PAYLOAD, localeCode: "ja-JP" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF29Patch(
      new Request(`https://app.test/api/v2/prod/multilingual-voice/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF29Patch(
      new Request(`https://app.test/api/v2/prod/multilingual-voice/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, localeCode: "es-ES", status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; auditChecksum: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const stream = await handleF29Stream(
      new Request(`https://app.test/api/v2/prod/multilingual-voice/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await stream.text();
    expect(sseText).toContain(`event: ${F29_EVENT_TYPE}`);

    const idor = await handleF29Get(
      new Request(`https://app.test/api/v2/prod/multilingual-voice/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF29Delete(
      new Request(`https://app.test/api/v2/prod/multilingual-voice/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries.length).toBe(1);

    const resurrect = await handleF29Create(
      new Request("https://app.test/api/v2/prod/multilingual-voice", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f29" },
        body: JSON.stringify({ ...VALID_PAYLOAD, localeCode: "de-DE" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded < 500ms fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF29Create(
      new Request("https://app.test/api/v2/prod/multilingual-voice", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f29-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      ttfaMs: number;
      result: { fallbackBudgetMet: boolean; codec: string };
    };
    expect(json.status).toBe("DEGRADED_COMPLETED");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.ttfaMs).toBeLessThan(500);
    expect(json.result.fallbackBudgetMet).toBe(true);
    expect(json.result.codec).toBe("pcm16");

    const limited = await handleF29Create(
      new Request("https://app.test/api/v2/prod/multilingual-voice", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f29-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

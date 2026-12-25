import { describe, expect, it } from "vitest";

import {
  TenantResilienceController,
  verifyChainedAuditChecksum,
} from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { AccentClaritySessionRow } from "@/lib/prod/batch10-repositories";
import {
  evaluateAccentClarity,
  F48_EVENT_TYPE,
  handleF48Create,
  handleF48Delete,
  handleF48Get,
  handleF48List,
  handleF48Patch,
  handleF48Stream,
} from "@/lib/prod/f48-accent-clarity";

const TEST_HMAC = new Uint8Array(32).fill(48);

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
  AccentClaritySessionRow,
  { readonly flaggedTermsCount: number; readonly clarityScorePct: number }
> {
  const store = new Map<string, AccentClaritySessionRow>();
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
      input: CreateStateInput & { readonly flaggedTermsCount: number; readonly clarityScorePct: number },
    ) {
      const row: AccentClaritySessionRow = {
        id: `f48-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        flaggedTermsCount: input.flaggedTermsCount,
        clarityScorePct: input.clarityScorePct,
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
      input: UpdateStateInput & { readonly flaggedTermsCount?: number; readonly clarityScorePct?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: AccentClaritySessionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        flaggedTermsCount: input.flaggedTermsCount ?? row.flaggedTermsCount,
        clarityScorePct: input.clarityScorePct ?? row.clarityScorePct,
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
  speakingRateWpm: 152,
  tokens: [
    { term: "idempotency", asrConfidence: 0.62, syllableCount: 5, isTechnicalTerm: true },
    { term: "architecture", asrConfidence: 0.91, syllableCount: 4, isTechnicalTerm: true },
    { term: "telemetry", asrConfidence: 0.71, syllableCount: 4, isTechnicalTerm: true },
    { term: "summary", asrConfidence: 0.95, syllableCount: 3, isTechnicalTerm: false },
  ],
  preserveAccentIdentity: true,
  simulateDegraded: false,
};

describe("R06-F48 Accent Clarity & Prosody Trainer", () => {
  it("flags tokens below 0.75 ASR confidence and generates respectful syllable-stress cues", () => {
    const res = evaluateAccentClarity(VALID_PAYLOAD, false);
    expect(res.flaggedTermsCount).toBe(2);
    expect(res.respectfulCoachingVerified).toBe(true);
    expect(res.preserveAccentIdentity).toBe(true);
    expect(res.cues.map((c) => c.term)).toEqual(["idempotency", "telemetry"]);
    expect(res.clarityScorePct).toBeGreaterThan(70);
    expect(res.clarityScorePct).toBeLessThan(85);
    expect(res.cues[0]?.articulationTip.toLowerCase()).toContain("natural accent");
    expect(res.cues[0]?.stressCue).toContain("syllable");
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF48List(new Request("https://app.test/api/v2/prod/accent-clarity"), {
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

    const forbidden = await handleF48Create(
      new Request("https://app.test/api/v2/prod/accent-clarity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer"), hmacKey: TEST_HMAC },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF48Create(
      new Request("https://app.test/api/v2/prod/accent-clarity", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ speakingRateWpm: 999, tokens: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, chained checksum, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = {
      repo,
      usageLedger,
      authDeps: makeAuthDeps("owner"),
      hmacKey: TEST_HMAC,
    };

    const created = await handleF48Create(
      new Request("https://app.test/api/v2/prod/accent-clarity", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f48" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      flaggedTermsCount: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.flaggedTermsCount).toBe(2);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F48_EVENT_TYPE);

    const replay = await handleF48Create(
      new Request("https://app.test/api/v2/prod/accent-clarity", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f48" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF48Create(
      new Request("https://app.test/api/v2/prod/accent-clarity", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f48" },
        body: JSON.stringify({ ...VALID_PAYLOAD, speakingRateWpm: 180 }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF48Patch(
      new Request(`https://app.test/api/v2/prod/accent-clarity/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF48Patch(
      new Request(`https://app.test/api/v2/prod/accent-clarity/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string; auditChecksum: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("REVIEWED");
    const rowAfterPatch = await repo.findById("tenant-a", createdJson.id);
    expect(rowAfterPatch).not.toBeNull();
    expect(
      verifyChainedAuditChecksum(
        patchedJson.auditChecksum,
        createdJson.auditChecksum,
        "tenant-a",
        "REVIEWED",
        rowAfterPatch!.payloadHash,
        TEST_HMAC,
      ),
    ).toBe(true);

    const stream = await handleF48Stream(
      new Request(`https://app.test/api/v2/prod/accent-clarity/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF48Get(
      new Request(`https://app.test/api/v2/prod/accent-clarity/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const spoofTarget = await handleF48Create(
      new Request("https://app.test/api/v2/prod/accent-clarity", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-spoof" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetTenantId: "tenant-other" }),
      }),
      deps,
    );
    expect(spoofTarget.status).toBe(404);

    const del = await handleF48Delete(
      new Request(`https://app.test/api/v2/prod/accent-clarity/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF48Create(
      new Request("https://app.test/api/v2/prod/accent-clarity", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f48" },
        body: JSON.stringify({ ...VALID_PAYLOAD, speakingRateWpm: 130 }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded < 500ms fallback", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF48Create(
      new Request("https://app.test/api/v2/prod/accent-clarity", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean; latencyMs: number };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF48Create(
      new Request("https://app.test/api/v2/prod/accent-clarity", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

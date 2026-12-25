import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { JargonTranslatorDrillRow } from "@/lib/prod/batch12-repositories";
import {
  evaluateJargonExplanation,
  F60_EVENT_TYPE,
  handleF60Create,
  handleF60Delete,
  handleF60Get,
  handleF60List,
  handleF60Patch,
  handleF60Stream,
} from "@/lib/prod/f60-jargon-translator";

const TEST_HMAC = new Uint8Array(32).fill(60);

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
  JargonTranslatorDrillRow,
  { readonly audiencePersona: string; readonly clarityScore1To5: number }
> {
  const store = new Map<string, JargonTranslatorDrillRow>();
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
      input: CreateStateInput & { readonly audiencePersona: string; readonly clarityScore1To5: number },
    ) {
      const row: JargonTranslatorDrillRow = {
        id: `f60-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        audiencePersona: input.audiencePersona,
        clarityScore1To5: input.clarityScore1To5,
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
      input: UpdateStateInput & { readonly audiencePersona?: string; readonly clarityScore1To5?: number },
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
      const next: JargonTranslatorDrillRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        audiencePersona: input.audiencePersona ?? row.audiencePersona,
        clarityScore1To5: input.clarityScore1To5 ?? row.clarityScore1To5,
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

const JARGON_HEAVY_PAYLOAD = {
  topic: "Checkout reliability redesign",
  audiencePersona: "CLINICIAN" as const,
  explanationText:
    "We added Kubernetes idempotency with Kafka backpressure, Redis cache sharding, and gRPC protobuf telemetry to lower p99 latency.",
  extraJargonTerms: [],
  simulateDegraded: false,
};

const PLAIN_PAYLOAD = {
  topic: "Checkout reliability redesign",
  audiencePersona: "EXECUTIVE" as const,
  explanationText:
    "We added a safety check so orders are never charged twice. Our systems now recover automatically when a server slows down, keeping checkout fast for customers.",
  extraJargonTerms: [],
  simulateDegraded: false,
};

describe("R06-F60 Cross-Functional Jargon Translator", () => {
  it("scores jargon density and clarity 1-5 with plain-language analogy rewrites", () => {
    const dense = evaluateJargonExplanation(JARGON_HEAVY_PAYLOAD, false);
    expect(dense.jargonTermHits).toBeGreaterThanOrEqual(5);
    expect(dense.jargonDensityPct).toBeGreaterThan(20);
    expect(dense.clarityScore1To5).toBeLessThanOrEqual(2);
    expect(dense.readabilityGrade).toBe("DENSE");
    expect(dense.analogyRewrites.length).toBeGreaterThanOrEqual(5);
    expect(dense.analogyRewrites[0]?.audienceNote).toContain("patient safety");
    expect(dense.drillSnapshotSha256).toHaveLength(64);

    const plain = evaluateJargonExplanation(PLAIN_PAYLOAD, false);
    expect(plain.jargonTermHits).toBe(0);
    expect(plain.jargonDensityPct).toBe(0);
    expect(plain.clarityScore1To5).toBe(5);
    expect(plain.readabilityGrade).toBe("PLAIN");
    expect(plain.analogyRewrites).toHaveLength(0);
  });

  it("enforces fail-closed auth 401/403 and Zod 400 validation", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF60List(
      new Request("https://app.test/api/v2/prod/jargon-translator"),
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

    const forbidden = await handleF60Create(
      new Request("https://app.test/api/v2/prod/jargon-translator", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(PLAIN_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF60Create(
      new Request("https://app.test/api/v2/prod/jargon-translator", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          topic: "x",
          audiencePersona: "UNKNOWN",
          explanationText: "short",
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF60Create(
      new Request("https://app.test/api/v2/prod/jargon-translator", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f60" },
        body: JSON.stringify(JARGON_HEAVY_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      version: number;
      audiencePersona: string;
      clarityScore1To5: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.audiencePersona).toBe("CLINICIAN");
    expect(createdJson.status).toBe("NEEDS_SIMPLIFICATION");
    expect(createdJson.clarityScore1To5).toBeGreaterThanOrEqual(1);
    expect(createdJson.clarityScore1To5).toBeLessThanOrEqual(5);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F60_EVENT_TYPE);

    const replay = await handleF60Create(
      new Request("https://app.test/api/v2/prod/jargon-translator", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f60" },
        body: JSON.stringify(JARGON_HEAVY_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF60Create(
      new Request("https://app.test/api/v2/prod/jargon-translator", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f60" },
        body: JSON.stringify({ ...JARGON_HEAVY_PAYLOAD, topic: "different-topic" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF60Patch(
      new Request(`https://app.test/api/v2/prod/jargon-translator/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "CLEAR_FOR_AUDIENCE" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF60Patch(
      new Request(`https://app.test/api/v2/prod/jargon-translator/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "EVALUATED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as { version: number; status: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("EVALUATED");

    const stream = await handleF60Stream(
      new Request(`https://app.test/api/v2/prod/jargon-translator/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF60Get(
      new Request(`https://app.test/api/v2/prod/jargon-translator/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF60Delete(
      new Request(`https://app.test/api/v2/prod/jargon-translator/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF60Create(
      new Request("https://app.test/api/v2/prod/jargon-translator", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f60" },
        body: JSON.stringify({ ...JARGON_HEAVY_PAYLOAD, topic: "resurrect-attempt" }),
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

    const first = await handleF60Create(
      new Request("https://app.test/api/v2/prod/jargon-translator", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...PLAIN_PAYLOAD, simulateDegraded: true }),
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

    const limited = await handleF60Create(
      new Request("https://app.test/api/v2/prod/jargon-translator", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(PLAIN_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

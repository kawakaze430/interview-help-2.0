import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { ConsentQuickCardRow } from "@/lib/prod/batch15-repositories";
import {
  F72_EVENT_TYPE,
  handleF72Create,
  handleF72Delete,
  handleF72Get,
  handleF72List,
  handleF72Patch,
  handleF72Stream,
  lookupConsentQuickCards,
} from "@/lib/prod/f72-consent-quick-card";

const TEST_HMAC = new Uint8Array(32).fill(72);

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
  ConsentQuickCardRow,
  { readonly matchedCardCount: number; readonly lookupLatencyMs: number }
> {
  const store = new Map<string, ConsentQuickCardRow>();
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
        readonly matchedCardCount: number;
        readonly lookupLatencyMs: number;
      },
    ) {
      const row: ConsentQuickCardRow = {
        id: `f72-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        matchedCardCount: input.matchedCardCount,
        lookupLatencyMs: input.lookupLatencyMs,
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
        readonly matchedCardCount?: number;
        readonly lookupLatencyMs?: number;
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
      const next: ConsentQuickCardRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        matchedCardCount: input.matchedCardCount ?? row.matchedCardCount,
        lookupLatencyMs: input.lookupLatencyMs ?? row.lookupLatencyMs,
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
  consentModeVisible: true as const,
  queryKeyword: "SLO",
  cards: [
    {
      acronym: "SLO",
      fact: "Service Level Objective defines target reliability over a rolling window.",
      metric: "99.95% monthly availability",
    },
    {
      acronym: "MTTR",
      fact: "Mean Time To Recovery tracks incident restoration speed.",
      metric: "<15 min p95",
    },
    {
      acronym: "SLA",
      fact: "Service Level Agreement binds SLO commitments into customer contracts.",
      metric: "99.9% contractual floor",
    },
  ],
  simulateDegraded: false,
};

describe("R06-F72 Consent-Mode Acronym & Fact Quick-Card", () => {
  it("performs deterministic <30ms indexed keyword lookup with policy-transparent flag", () => {
    const res = lookupConsentQuickCards(VALID_PAYLOAD, false);
    expect(res.within30msSla).toBe(true);
    expect(res.lookupLatencyMs).toBeLessThan(30);
    expect(res.policyTransparent).toBe(true);
    expect(res.consentModeVisible).toBe(true);
    expect(res.matchedCardCount).toBe(2);
    expect(res.matchedCards[0]?.acronym).toBe("SLO");
    expect(res.matchedCards[0]?.pinned).toBe(true);
  });

  it("enforces fail-closed auth 401/403 and Zod 400 including rejecting consentModeVisible: false", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF72List(
      new Request("https://app.test/api/v2/prod/consent-quick-card"),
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

    const forbidden = await handleF72Create(
      new Request("https://app.test/api/v2/prod/consent-quick-card", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const hiddenMode = await handleF72Create(
      new Request("https://app.test/api/v2/prod/consent-quick-card", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, consentModeVisible: false }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(hiddenMode.status).toBe(400);

    const invalid = await handleF72Create(
      new Request("https://app.test/api/v2/prod/consent-quick-card", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ consentModeVisible: true, queryKeyword: "", cards: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, CloudEvents 1.0, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF72Create(
      new Request("https://app.test/api/v2/prod/consent-quick-card", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f72" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      version: number;
      matchedCardCount: number;
      result: { policyTransparent: boolean; within30msSla: boolean };
      event: { specversion: string; type: string };
    };
    expect(createdJson.status).toBe("PINNED");
    expect(createdJson.matchedCardCount).toBe(2);
    expect(createdJson.result.policyTransparent).toBe(true);
    expect(createdJson.result.within30msSla).toBe(true);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F72_EVENT_TYPE);

    const replay = await handleF72Create(
      new Request("https://app.test/api/v2/prod/consent-quick-card", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f72" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF72Create(
      new Request("https://app.test/api/v2/prod/consent-quick-card", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f72" },
        body: JSON.stringify({ ...VALID_PAYLOAD, queryKeyword: "MTTR" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF72Patch(
      new Request(`https://app.test/api/v2/prod/consent-quick-card/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "ACTIVE" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const okPatch = await handleF72Patch(
      new Request(`https://app.test/api/v2/prod/consent-quick-card/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "ACTIVE" }),
      }),
      createdJson.id,
      deps,
    );
    expect(okPatch.status).toBe(200);
    const patchedJson = (await okPatch.json()) as { version: number; status: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("ACTIVE");

    const stream = await handleF72Stream(
      new Request(`https://app.test/api/v2/prod/consent-quick-card/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF72Get(
      new Request(`https://app.test/api/v2/prod/consent-quick-card/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF72Delete(
      new Request(`https://app.test/api/v2/prod/consent-quick-card/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF72Create(
      new Request("https://app.test/api/v2/prod/consent-quick-card", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f72" },
        body: JSON.stringify({ ...VALID_PAYLOAD, queryKeyword: "SLA" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF72Create(
      new Request("https://app.test/api/v2/prod/consent-quick-card", {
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
      matchedCardCount: number;
    };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.matchedCardCount).toBe(1);

    const limited = await handleF72Create(
      new Request("https://app.test/api/v2/prod/consent-quick-card", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

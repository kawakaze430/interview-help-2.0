import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { BlindPeerSwapMatchRow } from "@/lib/prod/batch11-repositories";
import {
  buildBlindPeerSwapMatch,
  F55_DEGRADED_SLA_MS,
  F55_EVENT_TYPE,
  F55_MATCH_SLA_SEC,
  handleF55Create,
  handleF55Delete,
  handleF55Get,
  handleF55List,
  handleF55Patch,
  handleF55Stream,
} from "@/lib/prod/f55-blind-peer-swap";

const TEST_HMAC = new Uint8Array(32).fill(55);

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
  BlindPeerSwapMatchRow,
  { readonly blindAlias: string; readonly levelBand: string }
> {
  const store = new Map<string, BlindPeerSwapMatchRow>();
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
      input: CreateStateInput & { readonly blindAlias: string; readonly levelBand: string },
    ) {
      const row: BlindPeerSwapMatchRow = {
        id: `f55-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        blindAlias: input.blindAlias,
        levelBand: input.levelBand,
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
      input: UpdateStateInput & { readonly blindAlias?: string; readonly levelBand?: string },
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
      const next: BlindPeerSwapMatchRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        blindAlias: input.blindAlias ?? row.blindAlias,
        levelBand: input.levelBand ?? row.levelBand,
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
  candidateId: "cand-private-98765",
  candidateEmail: "alice.secret@example.org",
  candidateName: "Alice Secretname",
  roleTrack: "backend" as const,
  levelBand: "L6" as const,
  preferredRoundTypes: ["system_design" as const, "coding" as const],
  timezoneOffsetHours: -8,
  availabilityWindowMin: 60,
  simulateDegraded: false,
};

describe("R06-F55 Blind Peer-Swap Mock Exchange", () => {
  it("generates PII-free SHA-256 blinded alias, shared 2-round question pack, free swap, and <120s match SLA", () => {
    const res = buildBlindPeerSwapMatch(VALID_PAYLOAD, "tenant-a", "seed-1", false);
    expect(res.blindAlias).toMatch(/^peer-[0-9a-f]{12}$/);
    expect(res.partnerBlindAlias).toMatch(/^peer-[0-9a-f]{12}$/);
    expect(res.blindAlias).not.toBe(res.partnerBlindAlias);
    expect(res.piiStrippedVerified).toBe(true);
    expect(res.freeSwapVerified).toBe(true);
    expect(res.exchangeCostUsd).toBe(0);
    expect(res.rounds).toHaveLength(2);
    expect(res.rounds[0]?.interviewerAlias).toBe(res.blindAlias);
    expect(res.rounds[1]?.intervieweeAlias).toBe(res.blindAlias);
    expect(res.estimatedMatchSec).toBeLessThanOrEqual(F55_MATCH_SLA_SEC);
    expect(res.withinMatchSla).toBe(true);
    expect(res.matchManifestSha256).toHaveLength(64);

    const raw = JSON.stringify(res).toLowerCase();
    expect(raw).not.toContain("alice.secret@example.org");
    expect(raw).not.toContain("alice secretname");
    expect(raw).not.toContain("cand-private-98765");
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF55List(new Request("https://app.test/api/v2/prod/blind-peer-swap"), {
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

    const forbidden = await handleF55Create(
      new Request("https://app.test/api/v2/prod/blind-peer-swap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF55Create(
      new Request("https://app.test/api/v2/prod/blind-peer-swap", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          levelBand: "L9",
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, CloudEvents 1.0, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF55Create(
      new Request("https://app.test/api/v2/prod/blind-peer-swap", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f55" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      blindAlias: string;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(createdJson.blindAlias).toMatch(/^peer-[0-9a-f]{12}$/);
    expect(createdJson.auditChecksum).toHaveLength(64);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F55_EVENT_TYPE);

    const replay = await handleF55Create(
      new Request("https://app.test/api/v2/prod/blind-peer-swap", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f55" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF55Create(
      new Request("https://app.test/api/v2/prod/blind-peer-swap", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f55" },
        body: JSON.stringify({ ...VALID_PAYLOAD, levelBand: "L5" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const patchOk = await handleF55Patch(
      new Request(`https://app.test/api/v2/prod/blind-peer-swap/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "IN_SESSION" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patchOk.status).toBe(200);
    const patchedJson = (await patchOk.json()) as { version: number; status: string; auditChecksum: string };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("IN_SESSION");
    expect(patchedJson.auditChecksum).not.toBe(createdJson.auditChecksum);

    const badVer = await handleF55Patch(
      new Request(`https://app.test/api/v2/prod/blind-peer-swap/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "COMPLETED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF55Stream(
      new Request(`https://app.test/api/v2/prod/blind-peer-swap/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF55Get(
      new Request(`https://app.test/api/v2/prod/blind-peer-swap/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF55Delete(
      new Request(`https://app.test/api/v2/prod/blind-peer-swap/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    // Soft-deleted record must return 404 BEFORE 409 idempotency payload hash mismatch check
    const resurrect = await handleF55Create(
      new Request("https://app.test/api/v2/prod/blind-peer-swap", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f55" },
        body: JSON.stringify({ ...VALID_PAYLOAD, levelBand: "L7" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded <500ms cache fallback", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF55Create(
      new Request("https://app.test/api/v2/prod/blind-peer-swap", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f55-1" },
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
    expect(json.status).toBe("DEGRADED_CACHE");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.latencyMs).toBeLessThan(F55_DEGRADED_SLA_MS);

    const limited = await handleF55Create(
      new Request("https://app.test/api/v2/prod/blind-peer-swap", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-f55-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

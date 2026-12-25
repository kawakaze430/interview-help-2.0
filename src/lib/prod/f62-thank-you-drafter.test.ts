import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { ThankYouFollowUpDraftRow } from "@/lib/prod/batch13-repositories";
import {
  buildThankYouDraft,
  F62_EVENT_TYPE,
  handleF62Create,
  handleF62Delete,
  handleF62Get,
  handleF62List,
  handleF62Patch,
  handleF62Stream,
} from "@/lib/prod/f62-thank-you-drafter";

const TEST_HMAC = new Uint8Array(32).fill(62);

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
  ThankYouFollowUpDraftRow,
  { readonly clicheCount: number; readonly lineCount: number }
> {
  const store = new Map<string, ThankYouFollowUpDraftRow>();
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
      input: CreateStateInput & { readonly clicheCount: number; readonly lineCount: number },
    ) {
      const row: ThankYouFollowUpDraftRow = {
        id: `f62-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        clicheCount: input.clicheCount,
        lineCount: input.lineCount,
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
      input: UpdateStateInput & { readonly clicheCount?: number; readonly lineCount?: number },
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
      const next: ThankYouFollowUpDraftRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        clicheCount: input.clicheCount ?? row.clicheCount,
        lineCount: input.lineCount ?? row.lineCount,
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
  interviewerName: "Priya Nair",
  companyName: "Northstar Cloud",
  roleTitle: "Staff Platform Engineer",
  topicsDiscussed: [
    "multi-region failover latency",
    "zero-downtime schema migrations",
  ],
  followUpProofPoint: "Reduced cross-region p99 replication lag from 840ms to 190ms using batched WAL shipping",
  simulateDegraded: false,
};

describe("R06-F62 Contextual Thank-You & Follow-Up Drafter", () => {
  it("generates a 3-line tailored email with zero cliches and <3s SLA, stripping injected cliches", () => {
    const res = buildThankYouDraft(
      {
        ...VALID_PAYLOAD,
        topicsDiscussed: ["great speaking with you about failover latency"],
        followUpProofPoint: "I am a passionate self-starter who cut lag by 62% — thank you for your time",
      },
      false,
      45,
    );
    expect(res.lineCount).toBe(3);
    expect(res.emailLines).toHaveLength(3);
    expect(res.clicheCount).toBe(0);
    expect(res.draftWithinSla).toBe(true);
    expect(res.strippedInputCliches.length).toBeGreaterThanOrEqual(2);
    expect(res.emailBody).toContain("Priya Nair");
    expect(res.emailBody).toContain("Northstar Cloud");
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF62List(
      new Request("https://app.test/api/v2/prod/thank-you-drafter"),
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

    const forbidden = await handleF62Create(
      new Request("https://app.test/api/v2/prod/thank-you-drafter", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const badPayload = await handleF62Create(
      new Request("https://app.test/api/v2/prod/thank-you-drafter", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ...VALID_PAYLOAD, topicsDiscussed: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(badPayload.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF62Create(
      new Request("https://app.test/api/v2/prod/thank-you-drafter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f62" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      lineCount: number;
      clicheCount: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.lineCount).toBe(3);
    expect(createdJson.clicheCount).toBe(0);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F62_EVENT_TYPE);

    const replay = await handleF62Create(
      new Request("https://app.test/api/v2/prod/thank-you-drafter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f62" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF62Create(
      new Request("https://app.test/api/v2/prod/thank-you-drafter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f62" },
        body: JSON.stringify({ ...VALID_PAYLOAD, roleTitle: "Principal SRE" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF62Patch(
      new Request(`https://app.test/api/v2/prod/thank-you-drafter/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF62Patch(
      new Request(`https://app.test/api/v2/prod/thank-you-drafter/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);

    const stream = await handleF62Stream(
      new Request(`https://app.test/api/v2/prod/thank-you-drafter/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF62Get(
      new Request(`https://app.test/api/v2/prod/thank-you-drafter/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF62Delete(
      new Request(`https://app.test/api/v2/prod/thank-you-drafter/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF62Create(
      new Request("https://app.test/api/v2/prod/thank-you-drafter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f62" },
        body: JSON.stringify({ ...VALID_PAYLOAD, roleTitle: "Resurrect Attempt" }),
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

    const first = await handleF62Create(
      new Request("https://app.test/api/v2/prod/thank-you-drafter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF62Create(
      new Request("https://app.test/api/v2/prod/thank-you-drafter", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

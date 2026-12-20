import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { TakeHomeRepoReviewRow } from "@/lib/prod/batch11-repositories";
import {
  evaluateTakeHomeRepo,
  F51_REQUIRED_DEFENSE_QUESTIONS,
  handleF51Create,
  handleF51Delete,
  handleF51Get,
  handleF51List,
  handleF51Patch,
  handleF51Stream,
} from "@/lib/prod/f51-take-home-reviewer";

const TEST_HMAC = new Uint8Array(32).fill(51);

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
  TakeHomeRepoReviewRow,
  { readonly repoName: string; readonly defenseQuestionCount: number }
> {
  const store = new Map<string, TakeHomeRepoReviewRow>();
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
      input: CreateStateInput & { readonly repoName: string; readonly defenseQuestionCount: number },
    ) {
      const row: TakeHomeRepoReviewRow = {
        id: `f51-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        repoName: input.repoName,
        defenseQuestionCount: input.defenseQuestionCount,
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
      input: UpdateStateInput & { readonly repoName?: string; readonly defenseQuestionCount?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: TakeHomeRepoReviewRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        repoName: input.repoName ?? row.repoName,
        defenseQuestionCount: input.defenseQuestionCount ?? row.defenseQuestionCount,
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
  repoName: "payments-ledger-takehome",
  readmeText: "Setup instructions: yarn install && yarn test. Architecture and design trade-offs are documented below.",
  files: [
    { path: "src/ledger/engine.ts", lines: 240, hasTests: true, complexityScore: 42 },
    { path: "src/api/transfers.ts", lines: 180, hasTests: true, complexityScore: 30 },
    { path: "src/db/pool.ts", lines: 90, hasTests: false, complexityScore: 18 },
  ],
  simulateDegraded: false,
};

describe("R06-F51 Take-Home Repo & README Reviewer", () => {
  it("generates exactly 10 repo-specific defense questions and scores coverage & README clarity", () => {
    const res = evaluateTakeHomeRepo(VALID_PAYLOAD, false);
    expect(res.defenseQuestions).toHaveLength(F51_REQUIRED_DEFENSE_QUESTIONS);
    expect(res.defenseQuestions[0]?.question).toContain("payments-ledger-takehome");
    expect(res.testCoveragePct).toBe(67);
    expect(res.readmeClarityScorePct).toBe(100);
    expect(res.repoSnapshotSha256).toHaveLength(64);
  });

  it("enforces fail-closed auth 401/403 and Zod 400 validation", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF51List(new Request("https://app.test/api/v2/prod/take-home-reviewer"), {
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

    const forbidden = await handleF51Create(
      new Request("https://app.test/api/v2/prod/take-home-reviewer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF51Create(
      new Request("https://app.test/api/v2/prod/take-home-reviewer", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ repoName: "x", readmeText: "short", files: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF51Create(
      new Request("https://app.test/api/v2/prod/take-home-reviewer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f51" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      defenseQuestionCount: number;
      event: { specversion: string };
    };
    expect(createdJson.defenseQuestionCount).toBe(10);
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF51Create(
      new Request("https://app.test/api/v2/prod/take-home-reviewer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f51" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF51Create(
      new Request("https://app.test/api/v2/prod/take-home-reviewer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f51" },
        body: JSON.stringify({ ...VALID_PAYLOAD, repoName: "other-repo" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF51Patch(
      new Request(`https://app.test/api/v2/prod/take-home-reviewer/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "DEFENSE_READY" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF51Stream(
      new Request(`https://app.test/api/v2/prod/take-home-reviewer/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF51Get(
      new Request(`https://app.test/api/v2/prod/take-home-reviewer/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF51Delete(
      new Request(`https://app.test/api/v2/prod/take-home-reviewer/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF51Create(
      new Request("https://app.test/api/v2/prod/take-home-reviewer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f51" },
        body: JSON.stringify({ ...VALID_PAYLOAD, repoName: "resurrect-repo" }),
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

    const first = await handleF51Create(
      new Request("https://app.test/api/v2/prod/take-home-reviewer", {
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

    const limited = await handleF51Create(
      new Request("https://app.test/api/v2/prod/take-home-reviewer", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

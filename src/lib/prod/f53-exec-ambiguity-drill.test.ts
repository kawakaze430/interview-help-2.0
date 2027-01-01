import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { ExecAmbiguityDrillRow } from "@/lib/prod/batch11-repositories";
import {
  evaluateExecAmbiguityDrill,
  F53_EVENT_TYPE,
  handleF53Create,
  handleF53Delete,
  handleF53Get,
  handleF53List,
  handleF53Patch,
  handleF53Stream,
} from "@/lib/prod/f53-exec-ambiguity-drill";

const TEST_HMAC = crypto.getRandomValues(new Uint8Array(32));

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
  ExecAmbiguityDrillRow,
  { readonly levelBand: string; readonly overallScorePct: number }
> {
  const store = new Map<string, ExecAmbiguityDrillRow>();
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
      input: CreateStateInput & { readonly levelBand: string; readonly overallScorePct: number },
    ) {
      const row: ExecAmbiguityDrillRow = {
        id: `f53-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        levelBand: input.levelBand,
        overallScorePct: input.overallScorePct,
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
      input: UpdateStateInput & { readonly levelBand?: string; readonly overallScorePct?: number },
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
      const next: ExecAmbiguityDrillRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        levelBand: input.levelBand ?? row.levelBand,
        overallScorePct: input.overallScorePct ?? row.overallScorePct,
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

const STRONG_PAYLOAD = {
  levelBand: "L7_PRINCIPAL" as const,
  promptText: "Our enterprise platform growth stalled; redesign the org and H2 roadmap.",
  clarifyingQuestions: [
    "What are the explicit scope boundaries, budget constraint, and target KPI baseline?",
    "Which executive stakeholders own the final decision and what timeline deadline applies?",
    "What are our non-goals for v1 and acceptable reliability vs. latency trade-offs?",
  ],
  proposedStrategy:
    "Phase H2 around customer retention metrics, weigh buy vs build cost and blast radius trade-offs, mitigate technical debt with reversible pilots, and align org ownership via RACI with finance and VP stakeholders.",
  simulateDegraded: false,
};

const WEAK_PAYLOAD = {
  levelBand: "VP" as const,
  promptText: "Our enterprise platform growth stalled; redesign the org and H2 roadmap.",
  clarifyingQuestions: [] as string[],
  proposedStrategy: "Rewrite the core backend services immediately and hire ten more engineers.",
  simulateDegraded: false,
};

describe("R06-F53 Staff/Exec Ambiguity Probe Drills", () => {
  it("rewards clarifying questions and strong scoping/trade-off/alignment rubric signals", () => {
    const strong = evaluateExecAmbiguityDrill(STRONG_PAYLOAD, false, 12);
    const weak = evaluateExecAmbiguityDrill(WEAK_PAYLOAD, false, 12);

    expect(strong.jumpedToSolution).toBe(false);
    expect(weak.jumpedToSolution).toBe(true);
    expect(strong.scopingScorePct).toBeGreaterThan(weak.scopingScorePct);
    expect(strong.tradeoffScorePct).toBeGreaterThan(weak.tradeoffScorePct);
    expect(strong.alignmentScorePct).toBeGreaterThan(weak.alignmentScorePct);
    expect(strong.overallScorePct).toBeGreaterThan(weak.overallScorePct);
    expect(strong.followUpProbes.length).toBeGreaterThan(0);
    expect(weak.followUpProbes[0]).toContain("clarifying questions");
    expect(strong.rubricChecksumSha256).toHaveLength(64);
    expect(strong.degradedWithinSla).toBe(true);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF53List(
      new Request("https://app.test/api/v2/prod/exec-ambiguity-drill"),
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

    const forbidden = await handleF53Create(
      new Request("https://app.test/api/v2/prod/exec-ambiguity-drill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(STRONG_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const badPayload = await handleF53Create(
      new Request("https://app.test/api/v2/prod/exec-ambiguity-drill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          levelBand: "INVALID_BAND",
          promptText: "short",
          proposedStrategy: "tiny",
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(badPayload.status).toBe(400);

    const badJson = await handleF53Create(
      new Request("https://app.test/api/v2/prod/exec-ambiguity-drill", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{not-json",
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(badJson.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 200/409, soft delete blocking resurrection 404, IDOR 404, SSE, CloudEvents 1.0, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF53Create(
      new Request("https://app.test/api/v2/prod/exec-ambiguity-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f53" },
        body: JSON.stringify(STRONG_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      levelBand: string;
      overallScorePct: number;
      version: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.levelBand).toBe("L7_PRINCIPAL");
    expect(createdJson.overallScorePct).toBeGreaterThan(70);
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F53_EVENT_TYPE);

    const replay = await handleF53Create(
      new Request("https://app.test/api/v2/prod/exec-ambiguity-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f53" },
        body: JSON.stringify(STRONG_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF53Create(
      new Request("https://app.test/api/v2/prod/exec-ambiguity-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f53" },
        body: JSON.stringify({ ...STRONG_PAYLOAD, levelBand: "DIRECTOR" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const okPatch = await handleF53Patch(
      new Request(`https://app.test/api/v2/prod/exec-ambiguity-drill/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "REVIEWED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(okPatch.status).toBe(200);

    const badVer = await handleF53Patch(
      new Request(`https://app.test/api/v2/prod/exec-ambiguity-drill/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 1, status: "EVALUATED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF53Stream(
      new Request(`https://app.test/api/v2/prod/exec-ambiguity-drill/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF53Get(
      new Request(`https://app.test/api/v2/prod/exec-ambiguity-drill/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const crossTenantCreate = await handleF53Create(
      new Request("https://app.test/api/v2/prod/exec-ambiguity-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-cross" },
        body: JSON.stringify({ ...STRONG_PAYLOAD, targetTenantId: "tenant-other" }),
      }),
      deps,
    );
    expect(crossTenantCreate.status).toBe(404);

    const del = await handleF53Delete(
      new Request(`https://app.test/api/v2/prod/exec-ambiguity-drill/${createdJson.id}`, {
        method: "DELETE",
      }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF53Create(
      new Request("https://app.test/api/v2/prod/exec-ambiguity-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f53" },
        body: JSON.stringify({ ...STRONG_PAYLOAD, levelBand: "VP" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded <500ms cache fallback", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    resilience.setDegraded("tenant-a", true);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF53Create(
      new Request("https://app.test/api/v2/prod/exec-ambiguity-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...STRONG_PAYLOAD, simulateDegraded: false }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      latencyMs: number;
      result: { degradedWithinSla: boolean };
    };
    expect(json.status).toBe("DEGRADED_CACHE");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.result.degradedWithinSla).toBe(true);
    expect(json.latencyMs).toBeLessThan(500);

    const limited = await handleF53Create(
      new Request("https://app.test/api/v2/prod/exec-ambiguity-drill", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(STRONG_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

it("does not reward duplicate questions or ask an answered probe again", () => {
  const first = evaluateExecAmbiguityDrill(WEAK_PAYLOAD, false, 0);
  const probe = first.followUpProbes[0];
  const next = evaluateExecAmbiguityDrill({ ...WEAK_PAYLOAD, clarifyingQuestions: ["Which goal?", "WHICH GOAL?"],
    turns: [{ probe, answer: "Ask finance to own the cost and risk." }] }, false, 1);
  expect(next.clarifyingQuestionsCount).toBe(1);
  expect(next.followUpProbes).not.toContain(probe);
  expect(next.evidence.alternatives[0]).toContain("cost");
  expect(next.rubricVersion).toBe("exec-1");
});

it("branches on the last decision and rejects invented or repeated turns", async () => {
  const { CreateExecAmbiguityDrillSchema } = await import("./f53-exec-ambiguity-drill");
  const first = evaluateExecAmbiguityDrill(STRONG_PAYLOAD, false, 1);
  const initial = { probe: first.followUpProbes[0], answer: "I will run an experiment for two weeks." };
  const revised = { ...STRONG_PAYLOAD, turns: [initial] };
  const result = evaluateExecAmbiguityDrill(revised, false, 1);
  expect(result.phase).toBe("DEFEND");
  expect(result.followUpProbes[0]).toContain("experiment");
  expect(result.followUpProbes[0]).toContain("dependent systems");
  expect(CreateExecAmbiguityDrillSchema.safeParse(revised).success).toBe(true);
  expect(CreateExecAmbiguityDrillSchema.safeParse({ ...revised, turns: [initial, initial] }).success).toBe(false);
  expect(CreateExecAmbiguityDrillSchema.safeParse({ ...revised, turns: [{ ...initial, probe: "What about me?" }] }).success).toBe(false);
  expect(result.rubricChecksumSha256).not.toBe(first.rubricChecksumSha256);
});

it("finishes a six-turn interview without offering a seventh probe", () => {
  const turns: { probe: string; answer: string }[] = [];
  for (let i = 0; i < 6; i++) {
    const state = evaluateExecAmbiguityDrill({ ...STRONG_PAYLOAD, turns }, false, 0);
    expect(state.followUpProbes.length).toBeGreaterThan(0);
    turns.push({ probe: state.followUpProbes[0], answer: "Reduce the budget by " + (i + 1) + " percent." });
  }
  expect(evaluateExecAmbiguityDrill({ ...STRONG_PAYLOAD, turns }, false, 0)).toMatchObject({
    phase: "REVIEW", completedTurns: 6, followUpProbes: [],
  });
});

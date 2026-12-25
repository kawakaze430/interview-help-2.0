import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { AutonomousAgentRunRow } from "@/lib/prod/batch07-repositories";
import {
  executeAutonomousAgentPlan,
  F35_EVENT_TYPE,
  handleF35Create,
  handleF35Delete,
  handleF35Get,
  handleF35List,
  handleF35Patch,
  handleF35Stream,
} from "@/lib/prod/f35-autonomous-agent-v2";

const TEST_HMAC = new Uint8Array(32).fill(35);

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
  AutonomousAgentRunRow,
  { readonly agentProfile: string; readonly stepBudget: number }
> {
  const store = new Map<string, AutonomousAgentRunRow>();
  let seq = 1;
  return {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      for (const row of store.values()) {
        if (row.tenantId === tenantId && row.idempotencyKey === idempotencyKey)
          return row;
      }
      return null;
    },
    async findById(tenantId, id) {
      const row = store.get(id);
      if (!row || row.tenantId !== tenantId || row.deletedAt !== null)
        return null;
      return row;
    },
    async list(tenantId) {
      return [...store.values()].filter(
        (r) => r.tenantId === tenantId && r.deletedAt === null,
      );
    },
    async create(
      input: CreateStateInput & {
        readonly agentProfile: string;
        readonly stepBudget: number;
      },
    ) {
      const row: AutonomousAgentRunRow = {
        id: `f35-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        agentProfile: input.agentProfile,
        stepBudget: input.stepBudget,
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
        readonly agentProfile?: string;
        readonly stepBudget?: number;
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
      const next: AutonomousAgentRunRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        agentProfile: input.agentProfile ?? row.agentProfile,
        stepBudget: input.stepBudget ?? row.stepBudget,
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
      if (!row || row.tenantId !== tenantId || row.deletedAt !== null)
        return false;
      store.set(id, { ...row, deletedAt: new Date(), status: "ARCHIVED" });
      return true;
    },
  };
}

function makeFakeLedger(): ProdUsageLedgerRepository & {
  readonly entries: number[];
} {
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
  agentProfile: "talent-optimizer-v2",
  goal: "Optimize interview rubric scoring for staff backend role",
  stepBudget: 6,
  tokenBudget: 8000,
  steps: [
    {
      id: "plan",
      kind: "PLAN" as const,
      estimatedTokens: 600,
      description: "Draft evaluation graph",
    },
    {
      id: "tool_fetch",
      kind: "TOOL" as const,
      estimatedTokens: 900,
      description: "Load benchmark rubrics",
    },
    {
      id: "reflect",
      kind: "REFLECT" as const,
      estimatedTokens: 700,
      description: "Critique rubric weighting",
    },
    {
      id: "synthesize",
      kind: "SYNTHESIZE" as const,
      estimatedTokens: 500,
      description: "Emit final optimized rubric",
    },
  ],
  edges: [
    { from: "plan", to: "tool_fetch" },
    { from: "tool_fetch", to: "reflect" },
    { from: "reflect", to: "synthesize" },
  ],
  simulateDegraded: false,
};

describe("R06-F35 Self-Optimizing Autonomous Domain Agent v2", () => {
  it("executes valid acyclic plan with bounded budgets, SHA-256 trace digest, and <1500ms spin-up SLA", () => {
    const out = executeAutonomousAgentPlan("tenant-a", VALID_PAYLOAD, false);
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.result.spinUpSlaMet).toBe(true);
    expect(out.result.stepsExecuted).toBe(4);
    expect(out.result.tokensConsumed).toBe(2700);
    expect(out.result.budgetExhausted).toBe(false);
    expect(out.result.executionTraceDigestSha256).toMatch(/^[a-f0-9]{64}$/);
    expect(out.result.topologicalOrder).toEqual([
      "plan",
      "tool_fetch",
      "reflect",
      "synthesize",
    ]);

    const capped = executeAutonomousAgentPlan(
      "tenant-a",
      { ...VALID_PAYLOAD, stepBudget: 2 },
      false,
    );
    expect(capped.ok).toBe(true);
    if (!capped.ok) return;
    expect(capped.result.stepsExecuted).toBe(2);
    expect(capped.result.budgetExhausted).toBe(true);

    const tokenCapped = executeAutonomousAgentPlan(
      "tenant-a",
      { ...VALID_PAYLOAD, tokenBudget: 1000 },
      false,
    );
    expect(tokenCapped.ok).toBe(true);
    if (!tokenCapped.ok) return;
    expect(tokenCapped.result.stepsExecuted).toBe(1);
    expect(tokenCapped.result.tokensConsumed).toBe(600);
    expect(tokenCapped.result.budgetExhausted).toBe(true);
  });

  it("rejects cyclic agent plan graphs with 400 CYCLE_DETECTED", async () => {
    const cyclicPayload = {
      ...VALID_PAYLOAD,
      edges: [
        { from: "plan", to: "tool_fetch" },
        { from: "tool_fetch", to: "reflect" },
        { from: "reflect", to: "plan" },
      ],
    };

    const res = await handleF35Create(
      new Request("https://app.test/api/v2/prod/autonomous-agent-v2", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "cycle-1",
        },
        body: JSON.stringify(cyclicPayload),
      }),
      {
        repo: makeFakeRepo(),
        usageLedger: makeFakeLedger(),
        authDeps: makeAuthDeps("owner"),
        hmacKey: TEST_HMAC,
      },
    );
    expect(res.status).toBe(400);
    const json = (await res.json()) as {
      error: { code: string; cycleNodes?: string[] };
    };
    expect(json.error.code).toBe("CYCLE_DETECTED");
    expect(json.error.cycleNodes).toEqual(["plan", "reflect", "tool_fetch"]);
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF35List(
      new Request("https://app.test/api/v2/prod/autonomous-agent-v2"),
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

    const forbidden = await handleF35Create(
      new Request("https://app.test/api/v2/prod/autonomous-agent-v2", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      {
        repo,
        usageLedger: makeFakeLedger(),
        authDeps: makeAuthDeps("viewer"),
        hmacKey: TEST_HMAC,
      },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF35Create(
      new Request("https://app.test/api/v2/prod/autonomous-agent-v2", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ agentProfile: "x", steps: [] }),
      }),
      {
        repo,
        usageLedger: makeFakeLedger(),
        authDeps: makeAuthDeps("owner"),
        hmacKey: TEST_HMAC,
      },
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

    const created = await handleF35Create(
      new Request("https://app.test/api/v2/prod/autonomous-agent-v2", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-f35",
        },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      version: number;
      event: { specversion: string; type: string };
    };
    expect(createdJson.event.specversion).toBe("1.0");
    expect(createdJson.event.type).toBe(F35_EVENT_TYPE);

    const replay = await handleF35Create(
      new Request("https://app.test/api/v2/prod/autonomous-agent-v2", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-f35",
        },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF35Create(
      new Request("https://app.test/api/v2/prod/autonomous-agent-v2", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-f35",
        },
        body: JSON.stringify({ ...VALID_PAYLOAD, goal: "Different goal" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF35Patch(
      new Request(
        `https://app.test/api/v2/prod/autonomous-agent-v2/${createdJson.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedVersion: 99, status: "PAUSED" }),
        },
      ),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const patched = await handleF35Patch(
      new Request(
        `https://app.test/api/v2/prod/autonomous-agent-v2/${createdJson.id}`,
        {
          method: "PATCH",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ expectedVersion: 1, status: "PAUSED" }),
        },
      ),
      createdJson.id,
      deps,
    );
    expect(patched.status).toBe(200);
    const patchedJson = (await patched.json()) as {
      version: number;
      status: string;
    };
    expect(patchedJson.version).toBe(2);
    expect(patchedJson.status).toBe("PAUSED");

    const stream = await handleF35Stream(
      new Request(
        `https://app.test/api/v2/prod/autonomous-agent-v2/${createdJson.id}/stream`,
      ),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF35Get(
      new Request(
        `https://app.test/api/v2/prod/autonomous-agent-v2/${createdJson.id}`,
      ),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF35Delete(
      new Request(
        `https://app.test/api/v2/prod/autonomous-agent-v2/${createdJson.id}`,
        { method: "DELETE" },
      ),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([4]);

    const resurrect = await handleF35Create(
      new Request("https://app.test/api/v2/prod/autonomous-agent-v2", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "idem-f35",
        },
        body: JSON.stringify({ ...VALID_PAYLOAD, goal: "Mutated goal" }),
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

    const first = await handleF35Create(
      new Request("https://app.test/api/v2/prod/autonomous-agent-v2", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "deg-1",
        },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: true }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as {
      status: string;
      degradedFallbackUsed: boolean;
      result: { fallbackSlaMet: boolean; stepsExecuted: number };
    };
    expect(json.status).toBe("DEGRADED_COMPLETED");
    expect(json.degradedFallbackUsed).toBe(true);
    expect(json.result.fallbackSlaMet).toBe(true);
    expect(json.result.stepsExecuted).toBe(2);

    const limited = await handleF35Create(
      new Request("https://app.test/api/v2/prod/autonomous-agent-v2", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": "deg-2",
        },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { AutonomousNlExecutionRow } from "@/lib/prod/batch16-repositories";
import {
  handleF80Create,
  handleF80Delete,
  handleF80Get,
  handleF80List,
  handleF80Patch,
  handleF80Stream,
  validateExecutionDag,
} from "@/lib/prod/f80-autonomous-nl-execution";

const TEST_HMAC = new Uint8Array(32).fill(80);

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
  AutonomousNlExecutionRow,
  { readonly stepCount: number; readonly dagAcyclicVerified: boolean }
> {
  const store = new Map<string, AutonomousNlExecutionRow>();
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
      input: CreateStateInput & { readonly stepCount: number; readonly dagAcyclicVerified: boolean },
    ) {
      const row: AutonomousNlExecutionRow = {
        id: `f80-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        stepCount: input.stepCount,
        dagAcyclicVerified: input.dagAcyclicVerified,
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
      input: UpdateStateInput & { readonly stepCount?: number; readonly dagAcyclicVerified?: boolean },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: AutonomousNlExecutionRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        stepCount: input.stepCount ?? row.stepCount,
        dagAcyclicVerified: input.dagAcyclicVerified ?? row.dagAcyclicVerified,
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
  naturalLanguagePrompt: "Build a 14-day prep schedule and generate reference briefs for Staff SWE.",
  executionMode: "EXECUTE_WITH_GATES" as const,
  steps: [
    { stepId: "s1", action: "Extract target role gaps", dependsOn: [], requiresApproval: false },
    { stepId: "s2", action: "Generate 14-day study plan", dependsOn: ["s1"], requiresApproval: false },
    { stepId: "s3", action: "Export branded reference brief PDF", dependsOn: ["s2"], requiresApproval: true },
  ],
  simulateDegraded: false,
};

describe("R06-F80 Autonomous Natural-Language AI Execution", () => {
  it("validates acyclic DAGs with Kahn's algorithm and rejects cyclic graphs", () => {
    const ok = validateExecutionDag(VALID_PAYLOAD.steps);
    expect(ok).toEqual({ ok: true, order: ["s1", "s2", "s3"] });

    const cyclic = validateExecutionDag([
      { stepId: "a", action: "Step A", dependsOn: ["b"], requiresApproval: false },
      { stepId: "b", action: "Step B", dependsOn: ["a"], requiresApproval: false },
    ]);
    expect(cyclic.ok).toBe(false);
  });

  it("enforces fail-closed auth 401/403 and rejects cyclic DAGs with 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF80List(new Request("https://app.test/api/v2/prod/autonomous-nl-execution"), {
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

    const forbidden = await handleF80Create(
      new Request("https://app.test/api/v2/prod/autonomous-nl-execution", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const cycleRes = await handleF80Create(
      new Request("https://app.test/api/v2/prod/autonomous-nl-execution", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          ...VALID_PAYLOAD,
          steps: [
            { stepId: "a", action: "Step A", dependsOn: ["b"], requiresApproval: false },
            { stepId: "b", action: "Step B", dependsOn: ["a"], requiresApproval: false },
          ],
        }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(cycleRes.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF80Create(
      new Request("https://app.test/api/v2/prod/autonomous-nl-execution", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f80" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      stepCount: number;
      dagAcyclicVerified: boolean;
      event: { specversion: string };
    };
    expect(createdJson.stepCount).toBe(3);
    expect(createdJson.dagAcyclicVerified).toBe(true);
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF80Create(
      new Request("https://app.test/api/v2/prod/autonomous-nl-execution", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f80" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF80Create(
      new Request("https://app.test/api/v2/prod/autonomous-nl-execution", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f80" },
        body: JSON.stringify({ ...VALID_PAYLOAD, executionMode: "PLAN_ONLY" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF80Patch(
      new Request(`https://app.test/api/v2/prod/autonomous-nl-execution/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "APPROVED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF80Stream(
      new Request(`https://app.test/api/v2/prod/autonomous-nl-execution/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF80Get(
      new Request(`https://app.test/api/v2/prod/autonomous-nl-execution/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF80Delete(
      new Request(`https://app.test/api/v2/prod/autonomous-nl-execution/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF80Create(
      new Request("https://app.test/api/v2/prod/autonomous-nl-execution", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f80" },
        body: JSON.stringify({ ...VALID_PAYLOAD, executionMode: "PLAN_ONLY" }),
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

    const first = await handleF80Create(
      new Request("https://app.test/api/v2/prod/autonomous-nl-execution", {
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

    const limited = await handleF80Create(
      new Request("https://app.test/api/v2/prod/autonomous-nl-execution", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

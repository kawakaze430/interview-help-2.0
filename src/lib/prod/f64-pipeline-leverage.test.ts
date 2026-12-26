import { describe, expect, it } from "vitest";

import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { PipelineLeveragePlanRow } from "@/lib/prod/batch13-repositories";
import {
  handleF64Create,
  handleF64Delete,
  handleF64Get,
  handleF64List,
  handleF64Patch,
  handleF64Stream,
  solvePipelineLeverage,
} from "@/lib/prod/f64-pipeline-leverage";

const TEST_HMAC = crypto.getRandomValues(new Uint8Array(32));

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
  PipelineLeveragePlanRow,
  { readonly activeLoopsCount: number; readonly collisionCount: number }
> {
  const store = new Map<string, PipelineLeveragePlanRow>();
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
      input: CreateStateInput & { readonly activeLoopsCount: number; readonly collisionCount: number },
    ) {
      const row: PipelineLeveragePlanRow = {
        id: `f64-${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        activeLoopsCount: input.activeLoopsCount,
        collisionCount: input.collisionCount,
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
      input: UpdateStateInput & { readonly activeLoopsCount?: number; readonly collisionCount?: number },
    ) {
      const row = store.get(input.id);
      if (!row || row.tenantId !== input.tenantId || row.deletedAt !== null || row.version !== input.expectedVersion) {
        return null;
      }
      const next: PipelineLeveragePlanRow = {
        ...row,
        status: input.status,
        payloadHash: input.payloadHash,
        activeLoopsCount: input.activeLoopsCount ?? row.activeLoopsCount,
        collisionCount: input.collisionCount ?? row.collisionCount,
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
  targetAlignmentWeekIso: "2027-01-20T00:00:00Z",
  loops: [
    {
      company: "Alpha Corp",
      stage: "OFFER" as const,
      expectedDecisionDateIso: "2027-01-15T00:00:00Z",
      offerDeadlineDateIso: "2027-01-18T00:00:00Z",
      priorityRank: 2,
    },
    {
      company: "Beta Labs",
      stage: "FINAL" as const,
      expectedDecisionDateIso: "2027-01-28T00:00:00Z",
      priorityRank: 1,
    },
  ],
  simulateDegraded: false,
};

describe("R06-F64 Pipeline Leverage & Offer-Deadline Planner", () => {
  it("flags deadline collisions automatically and emits pacing recommendations", () => {
    const res = solvePipelineLeverage(VALID_PAYLOAD, false);
    expect(res.activeLoopsCount).toBe(2);
    expect(res.collisionCount).toBe(1);
    expect(res.collisions[0]?.severity).toBe("HIGH");
    expect(res.recommendations.find((r) => r.company === "Alpha Corp")?.action).toBe("EXTEND_DEADLINE");
    expect(res.recommendations.find((r) => r.company === "Beta Labs")?.action).toBe("ACCELERATE");
  });

  it("enforces fail-closed auth 401/403 and Zod validation 400", async () => {
    const repo = makeFakeRepo();
    const unauth = await handleF64List(new Request("https://app.test/api/v2/prod/pipeline-leverage"), {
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

    const forbidden = await handleF64Create(
      new Request("https://app.test/api/v2/prod/pipeline-leverage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("viewer") },
    );
    expect(forbidden.status).toBe(403);

    const invalid = await handleF64Create(
      new Request("https://app.test/api/v2/prod/pipeline-leverage", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ targetAlignmentWeekIso: "not-a-date", loops: [] }),
      }),
      { repo, usageLedger: makeFakeLedger(), authDeps: makeAuthDeps("owner") },
    );
    expect(invalid.status).toBe(400);
  });

  it("supports idempotency 201/200/409, optimistic lock 409, soft delete blocking resurrection 404, IDOR 404, SSE, and immutable ledger", async () => {
    const repo = makeFakeRepo();
    const usageLedger = makeFakeLedger();
    const deps = { repo, usageLedger, authDeps: makeAuthDeps("owner"), hmacKey: TEST_HMAC };

    const created = await handleF64Create(
      new Request("https://app.test/api/v2/prod/pipeline-leverage", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f64" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(created.status).toBe(201);
    const createdJson = (await created.json()) as {
      id: string;
      status: string;
      collisionCount: number;
      event: { specversion: string };
    };
    expect(createdJson.status).toBe("COLLISION_ALERT");
    expect(createdJson.collisionCount).toBe(1);
    expect(createdJson.event.specversion).toBe("1.0");

    const replay = await handleF64Create(
      new Request("https://app.test/api/v2/prod/pipeline-leverage", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f64" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(replay.status).toBe(200);
    expect(replay.headers.get("x-idempotency-replayed")).toBe("true");

    const conflict = await handleF64Create(
      new Request("https://app.test/api/v2/prod/pipeline-leverage", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f64" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetAlignmentWeekIso: "2027-02-01T00:00:00Z" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const badVer = await handleF64Patch(
      new Request(`https://app.test/api/v2/prod/pipeline-leverage/${createdJson.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ expectedVersion: 99, status: "ALIGNED" }),
      }),
      createdJson.id,
      deps,
    );
    expect(badVer.status).toBe(409);

    const stream = await handleF64Stream(
      new Request(`https://app.test/api/v2/prod/pipeline-leverage/${createdJson.id}/stream`),
      createdJson.id,
      deps,
    );
    expect(stream.status).toBe(200);
    expect(stream.headers.get("content-type")).toContain("text/event-stream");

    const idor = await handleF64Get(
      new Request(`https://app.test/api/v2/prod/pipeline-leverage/${createdJson.id}`),
      createdJson.id,
      { ...deps, authDeps: makeAuthDeps("owner", "tenant-b") },
    );
    expect(idor.status).toBe(404);

    const del = await handleF64Delete(
      new Request(`https://app.test/api/v2/prod/pipeline-leverage/${createdJson.id}`, { method: "DELETE" }),
      createdJson.id,
      deps,
    );
    expect(del.status).toBe(200);
    expect(usageLedger.entries).toEqual([1]);

    const resurrect = await handleF64Create(
      new Request("https://app.test/api/v2/prod/pipeline-leverage", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f64" },
        body: JSON.stringify({ ...VALID_PAYLOAD, targetAlignmentWeekIso: "2027-02-05T00:00:00Z" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces rate limits (429) and degraded fallback mode", async () => {
    const resilience = new TenantResilienceController(2, 30_000, 15_000, 1, 1);
    resilience.setDegraded("tenant-a", true);
    const deps = {
      repo: makeFakeRepo(),
      usageLedger: makeFakeLedger(),
      authDeps: makeAuthDeps("owner"),
      resilience,
      hmacKey: TEST_HMAC,
    };

    const first = await handleF64Create(
      new Request("https://app.test/api/v2/prod/pipeline-leverage", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-1" },
        body: JSON.stringify({ ...VALID_PAYLOAD, simulateDegraded: false }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const json = (await first.json()) as { status: string; degradedFallbackUsed: boolean };
    expect(json.status).toBe("DEGRADED_FALLBACK");
    expect(json.degradedFallbackUsed).toBe(true);

    const limited = await handleF64Create(
      new Request("https://app.test/api/v2/prod/pipeline-leverage", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "deg-2" },
        body: JSON.stringify(VALID_PAYLOAD),
      }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

it("reports same-day expiry risk even with limited analysis", () => {
  const r = solvePipelineLeverage({ ...VALID_PAYLOAD, loops: [
    VALID_PAYLOAD.loops[0], { ...VALID_PAYLOAD.loops[1], expectedDecisionDateIso: "2027-01-18T00:00:00Z" },
  ] }, true);
  expect(r.collisions[0]).toMatchObject({ earlierCompany: "Alpha Corp", gapDays: 0 });
});

it("rejects an expiration before its own decision and two copies of a process", async () => {
  const { CreatePipelineLeverageSchema } = await import("./f64-pipeline-leverage");
  const [a, b] = VALID_PAYLOAD.loops;
  expect(CreatePipelineLeverageSchema.safeParse({ ...VALID_PAYLOAD, loops: [a, a] }).success).toBe(false);
  expect(CreatePipelineLeverageSchema.safeParse({ ...VALID_PAYLOAD, loops: [{ ...a, offerDeadlineDateIso: "2026-12-31T00:00:00Z" }, b] }).success).toBe(false);
});

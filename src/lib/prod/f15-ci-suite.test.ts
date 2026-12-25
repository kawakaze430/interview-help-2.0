import { describe, expect, it } from "vitest";

import { signProdBearerToken, type ProdAuthDeps, type ProdRole } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CiQualitySnapshotRow } from "@/lib/prod/batch03-repositories";

import {
  detectContractDrift,
  evaluateIdorFuzzSuite,
  F15_CI_BUDGET_MS,
  F15_EVENT_TYPE,
  F15_FEATURE_CODE,
  handleF15Create,
  handleF15Delete,
  handleF15Get,
  handleF15List,
  handleF15Patch,
  handleF15Stream,
  validateCiRuntimeBudget,
} from "./f15-ci-suite";

const TEST_HMAC = new Uint8Array(32).fill(77);

function createHarness(rateLimitCapacity = 60) {
  const rows = new Map<string, CiQualitySnapshotRow>();
  const usage: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];

  const repo: FeatureStateRepository<
    CiQualitySnapshotRow,
    { readonly pipelineId: string; readonly driftCount: number }
  > = {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      for (const r of rows.values()) {
        if (r.tenantId === tenantId && r.idempotencyKey === idempotencyKey) return r;
      }
      return null;
    },
    async findById(tenantId, id) {
      const r = rows.get(id);
      if (!r || r.tenantId !== tenantId || r.deletedAt !== null) return null;
      return r;
    },
    async list(tenantId) {
      return Array.from(rows.values()).filter(
        (r) => r.tenantId === tenantId && r.deletedAt === null,
      );
    },
    async create(input: CreateStateInput & { pipelineId: string; driftCount: number }) {
      const now = new Date();
      const row: CiQualitySnapshotRow = {
        id: `f15-${rows.size + 1}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        pipelineId: input.pipelineId,
        driftCount: input.driftCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.set(row.id, row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & { pipelineId?: string; driftCount?: number },
    ) {
      const r = rows.get(input.id);
      if (
        !r ||
        r.tenantId !== input.tenantId ||
        r.deletedAt !== null ||
        r.version !== input.expectedVersion
      ) {
        return null;
      }
      const next: CiQualitySnapshotRow = {
        ...r,
        status: input.status,
        payloadHash: input.payloadHash,
        pipelineId: input.pipelineId ?? r.pipelineId,
        driftCount: input.driftCount ?? r.driftCount,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        version: r.version + 1,
        updatedAt: new Date(),
      };
      rows.set(next.id, next);
      return next;
    },
    async softDelete(tenantId, id) {
      const r = rows.get(id);
      if (!r || r.tenantId !== tenantId || r.deletedAt !== null) return false;
      rows.set(id, { ...r, deletedAt: new Date(), status: "ARCHIVED" });
      return true;
    },
  };

  const usageLedger: ProdUsageLedgerRepository = {
    async recordUsage(u) {
      usage.push({
        tenantId: u.tenantId,
        featureCode: u.featureCode,
        unitsConsumed: u.unitsConsumed,
      });
    },
    async sumUsage(tenantId, featureCode) {
      return usage
        .filter((u) => u.tenantId === tenantId && u.featureCode === featureCode)
        .reduce((acc, u) => acc + u.unitsConsumed, 0);
    },
  };

  const authDeps: ProdAuthDeps = {
    getSessionFn: async () => null,
    findApiKeyByHash: async () => null,
    findSessionMembership: async () => null,
    getBearerSigningKey: () => TEST_HMAC,
  };

  const makeAuth = (tenantId: string, actorId: string, roles: readonly ProdRole[]) => ({
    authorization: `Bearer ${signProdBearerToken(
      { tenantId, actorId, roles, exp: Math.floor(Date.now() / 1000) + 300 },
      TEST_HMAC,
    )}`,
  });

  return {
    deps: {
      repo,
      usageLedger,
      authDeps,
      resilience: new TenantResilienceController(5, 30_000, 15_000, rateLimitCapacity, 0),
      hmacKey: TEST_HMAC,
    },
    usageLedger,
    makeAuth,
  };
}

describe("R06-F15 Automated Contract, Load & Regression CI Suite", () => {
  it("classifies BREAKING, NON_BREAKING, and ADDED OpenAPI/Pact contract drift with exact driftCount", () => {
    const report = detectContractDrift(
      [
        {
          endpoint: "/api/v2/prod/ci-suite",
          method: "POST",
          fields: [
            { name: "pipelineId", type: "string", required: true },
            { name: "branch", type: "string", required: true },
            { name: "timeoutMs", type: "number", required: false },
          ],
        },
        {
          endpoint: "/api/v2/legacy/deprecated",
          method: "GET",
          fields: [{ name: "id", type: "string", required: true }],
        },
      ],
      [
        {
          endpoint: "/api/v2/prod/ci-suite",
          method: "POST",
          fields: [
            { name: "pipelineId", type: "number", required: true }, // BREAKING: type change
            { name: "branch", type: "string", required: false }, // NON_BREAKING: required -> optional
            { name: "timeoutMs", type: "number", required: true }, // BREAKING: optional -> required
            { name: "notes", type: "string", required: false }, // NON_BREAKING: optional field added
          ],
        },
        {
          endpoint: "/api/v2/prod/ci-suite/metrics",
          method: "GET",
          fields: [{ name: "passRate", type: "number", required: true }],
        },
      ],
    );

    expect(report.breakingCount).toBe(3); // endpoint removed + type change + optional->required
    expect(report.nonBreakingCount).toBe(2); // required->optional + optional field added
    expect(report.addedCount).toBe(1); // new endpoint added
    expect(report.driftCount).toBe(6);
  });

  it("generates deterministic property-based IDOR fuzz cases and evaluates pass rate", () => {
    const clean = evaluateIdorFuzzSuite(
      {
        seed: 2026,
        endpoints: ["/api/v2/prod/ci-suite/:id", "/api/v2/prod/job-clipper/:id"],
        casesPerEndpoint: 3,
        injectedFailureIndices: [],
      },
      false,
    );
    expect(clean.totalCases).toBe(6);
    expect(clean.passedCases).toBe(6);
    expect(clean.failedCases).toBe(0);
    expect(clean.passRate).toBe(1);

    const withFailure = evaluateIdorFuzzSuite(
      {
        seed: 2026,
        endpoints: ["/api/v2/prod/ci-suite/:id"],
        casesPerEndpoint: 4,
        injectedFailureIndices: [1],
      },
      false,
    );
    expect(withFailure.totalCases).toBe(4);
    expect(withFailure.failedCases).toBe(1);
    expect(withFailure.passRate).toBe(0.75);
  });

  it("validates CI runtime against the strict 8-minute (< 480,000ms) pipeline SLA budget", () => {
    const within = validateCiRuntimeBudget([
      { stage: "contract-diff", durationMs: 30_000 },
      { stage: "load-k6", durationMs: 180_000 },
      { stage: "regression", durationMs: 200_000 },
    ]);
    expect(within.budgetLimitMs).toBe(F15_CI_BUDGET_MS);
    expect(within.totalRuntimeMs).toBe(410_000);
    expect(within.withinBudget).toBe(true);
    expect(within.budgetRemainingMs).toBe(70_000);

    const exceeded = validateCiRuntimeBudget([
      { stage: "contract-diff", durationMs: 60_000 },
      { stage: "load-k6", durationMs: 240_000 },
      { stage: "regression", durationMs: 180_000 },
    ]);
    expect(exceeded.totalRuntimeMs).toBe(480_000);
    expect(exceeded.withinBudget).toBe(false);
  });

  it("enforces fail-closed auth (401/403), rejects spoofed headers, and validates Zod payloads (400)", async () => {
    const { deps, makeAuth } = createHarness();

    const unauth = await handleF15List(
      new Request("https://app.test/api/v2/prod/ci-suite", {
        headers: { "x-tenant-id": "spoof", "x-actor-id": "spoof", "x-actor-roles": "owner" },
      }),
      deps,
    );
    expect(unauth.status).toBe(401);

    const viewerCreate = await handleF15Create(
      new Request("https://app.test/api/v2/prod/ci-suite", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["viewer"]) },
        body: JSON.stringify({ pipelineId: "pipe-1" }),
      }),
      deps,
    );
    expect(viewerCreate.status).toBe(403);

    const invalidPayload = await handleF15Create(
      new Request("https://app.test/api/v2/prod/ci-suite", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["member"]) },
        body: JSON.stringify({ pipelineId: "x", commitSha: "not-a-hex-sha!" }),
      }),
      deps,
    );
    expect(invalidPayload.status).toBe(400);
  });

  it("supports full CRUD lifecycle: 201 create, 200 idempotent replay, 409 conflict, IDOR 404, 200 PATCH, 409 stale version, SSE CloudEvents 1.0, 200 DELETE, 404 resurrection blocked, immutable ledger", async () => {
    const { deps, usageLedger, makeAuth } = createHarness();
    const authA = makeAuth("tenant-a", "actor-a", ["member"]);
    const authB = makeAuth("tenant-b", "actor-b", ["member"]);

    const payload = {
      pipelineId: "gh-actions-9001",
      commitSha: "a1b2c3d4",
      branch: "main",
      baselineContracts: [
        {
          endpoint: "/api/v2/prod/ci-suite",
          method: "GET" as const,
          fields: [{ name: "items", type: "array" as const, required: true }],
        },
      ],
      candidateContracts: [
        {
          endpoint: "/api/v2/prod/ci-suite",
          method: "GET" as const,
          fields: [
            { name: "items", type: "array" as const, required: true },
            { name: "cursor", type: "string" as const, required: false },
          ],
        },
      ],
      stageDurations: [
        { stage: "contract-diff", durationMs: 12_000 },
        { stage: "idor-fuzz", durationMs: 25_000 },
        { stage: "regression-e2e", durationMs: 90_000 },
      ],
    };

    const c1 = await handleF15Create(
      new Request("https://app.test/api/v2/prod/ci-suite", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f15-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(c1.status).toBe(201);
    const created = (await c1.json()) as {
      id: string;
      version: number;
      driftCount: number;
      status: string;
      event: { specversion: string; type: string };
    };
    expect(created.driftCount).toBe(1);
    expect(created.status).toBe("PASSED");
    expect(created.event.specversion).toBe("1.0");
    expect(created.event.type).toBe(F15_EVENT_TYPE);

    const replay = await handleF15Create(
      new Request("https://app.test/api/v2/prod/ci-suite", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f15-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(replay.status).toBe(200);

    const conflict = await handleF15Create(
      new Request("https://app.test/api/v2/prod/ci-suite", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f15-1", ...authA },
        body: JSON.stringify({ ...payload, branch: "release/v2" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const idor = await handleF15Get(
      new Request(`https://app.test/api/v2/prod/ci-suite/${created.id}`, { headers: authB }),
      created.id,
      deps,
    );
    expect(idor.status).toBe(404);

    const patchOk = await handleF15Patch(
      new Request(`https://app.test/api/v2/prod/ci-suite/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, pipelineId: "gh-actions-9002" }),
      }),
      created.id,
      deps,
    );
    expect(patchOk.status).toBe(200);

    const patchStale = await handleF15Patch(
      new Request(`https://app.test/api/v2/prod/ci-suite/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, pipelineId: "gh-actions-stale" }),
      }),
      created.id,
      deps,
    );
    expect(patchStale.status).toBe(409);

    const streamRes = await handleF15Stream(
      new Request(`https://app.test/api/v2/prod/ci-suite/${created.id}/stream`, {
        headers: authA,
      }),
      created.id,
      deps,
    );
    expect(streamRes.status).toBe(200);
    expect(await streamRes.text()).toContain(F15_EVENT_TYPE);

    const delRes = await handleF15Delete(
      new Request(`https://app.test/api/v2/prod/ci-suite/${created.id}`, {
        method: "DELETE",
        headers: authA,
      }),
      created.id,
      deps,
    );
    expect(delRes.status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F15_FEATURE_CODE)).toBe(1);

    const resurrectSame = await handleF15Create(
      new Request("https://app.test/api/v2/prod/ci-suite", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f15-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(resurrectSame.status).toBe(404);

    const resurrectDiff = await handleF15Create(
      new Request("https://app.test/api/v2/prod/ci-suite", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f15-1", ...authA },
        body: JSON.stringify({ ...payload, branch: "different-after-delete" }),
      }),
      deps,
    );
    expect(resurrectDiff.status).toBe(404);
  });

  it("enforces per-tenant 429 rate limiting and < 500ms degraded fallback", async () => {
    const { deps, makeAuth } = createHarness(1);
    const auth = makeAuth("tenant-rl", "actor-rl", ["member"]);

    const first = await handleF15Create(
      new Request("https://app.test/api/v2/prod/ci-suite", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({
          pipelineId: "pipe-degraded-1",
          simulateDegraded: true,
        }),
      }),
      deps,
    );
    expect(first.status).toBe(201);
    const firstBody = (await first.json()) as { degradedFallbackUsed: boolean; latencyMs: number };
    expect(firstBody.degradedFallbackUsed).toBe(true);
    expect(firstBody.latencyMs).toBeLessThan(500);

    const limited = await handleF15List(
      new Request("https://app.test/api/v2/prod/ci-suite", { headers: auth }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

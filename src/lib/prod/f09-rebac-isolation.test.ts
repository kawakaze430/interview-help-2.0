import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import * as slugCollectionRoute from "@/app/api/v2/interview_help_2_0/r22-authzed-rebac-tenant-isolation/route";
import * as slugItemRoute from "@/app/api/v2/interview_help_2_0/r22-authzed-rebac-tenant-isolation/[id]/route";
import * as slugStreamRoute from "@/app/api/v2/interview_help_2_0/r22-authzed-rebac-tenant-isolation/[id]/stream/route";
import * as shortCollectionRoute from "@/app/api/v2/prod/rebac-isolation/route";
import * as shortItemRoute from "@/app/api/v2/prod/rebac-isolation/[id]/route";
import * as shortStreamRoute from "@/app/api/v2/prod/rebac-isolation/[id]/stream/route";
import { hashApiKey, type ProdAuthDeps } from "@/lib/auth/prod-guard";
import {
  computePayloadHash,
  TenantResilienceController,
  verifyChainedAuditChecksum,
} from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { RebacIncidentRow } from "@/lib/prod/batch02-repositories";
import {
  computeAvailabilitySla,
  computeZedToken,
  evaluateCircuitBreakerWindow,
  evaluateRebacGraph,
  F09_EVENT_TYPE,
  F09_FEATURE_CODE,
  handleF09Create,
  handleF09Delete,
  handleF09Get,
  handleF09List,
  handleF09Patch,
  handleF09Stream,
  planOutboxReplay,
  type F09HandlerDeps,
  type RelationshipTuple,
} from "@/lib/prod/f09-rebac-isolation";

const TEST_HMAC_KEY = new Uint8Array(32).fill(9);
const TENANT_A_KEY = "ih2_f09_tenant_a_member_key";
const TENANT_A_VIEWER_KEY = "ih2_f09_tenant_a_viewer_key";
const TENANT_B_KEY = "ih2_f09_tenant_b_member_key";

function createTestHarness(rateLimitCapacity = 10) {
  const rows: RebacIncidentRow[] = [];
  const usageRows: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];
  let seq = 1;

  const repo: FeatureStateRepository<
    RebacIncidentRow,
    { readonly decision: string; readonly zedToken: string }
  > = {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      return (
        rows.find((r) => r.tenantId === tenantId && r.idempotencyKey === idempotencyKey) ?? null
      );
    },
    async findById(tenantId, id) {
      return (
        rows.find((r) => r.tenantId === tenantId && r.id === id && r.deletedAt === null) ?? null
      );
    },
    async list(tenantId, limit = 50) {
      return rows
        .filter((r) => r.tenantId === tenantId && r.deletedAt === null)
        .slice(0, limit);
    },
    async create(input: CreateStateInput & { readonly decision: string; readonly zedToken: string }) {
      const now = new Date();
      const row: RebacIncidentRow = {
        id: `f09_${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        decision: input.decision,
        zedToken: input.zedToken,
        version: 1,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        deletedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      rows.push(row);
      return row;
    },
    async updateWithVersion(
      input: UpdateStateInput & { readonly decision?: string; readonly zedToken?: string },
    ) {
      const idx = rows.findIndex(
        (r) =>
          r.id === input.id &&
          r.tenantId === input.tenantId &&
          r.version === input.expectedVersion &&
          r.deletedAt === null,
      );
      if (idx === -1) return null;
      const prev = rows[idx];
      const next: RebacIncidentRow = {
        ...prev,
        status: input.status,
        decision: input.decision ?? prev.decision,
        zedToken: input.zedToken ?? prev.zedToken,
        payloadHash: input.payloadHash,
        payloadJson: input.payloadJson,
        resultJson: input.resultJson,
        auditChecksum: input.auditChecksum,
        degradedFallbackUsed: input.degradedFallbackUsed,
        version: prev.version + 1,
        updatedAt: new Date(),
      };
      rows[idx] = next;
      return next;
    },
    async softDelete(tenantId, id) {
      const idx = rows.findIndex(
        (r) => r.id === id && r.tenantId === tenantId && r.deletedAt === null,
      );
      if (idx === -1) return false;
      rows[idx] = { ...rows[idx], deletedAt: new Date(), status: "ARCHIVED" };
      return true;
    },
  };

  const usageLedger: ProdUsageLedgerRepository = {
    async recordUsage(input) {
      usageRows.push({
        tenantId: input.tenantId,
        featureCode: input.featureCode,
        unitsConsumed: input.unitsConsumed,
      });
    },
    async sumUsage(tenantId, featureCode) {
      return usageRows
        .filter((u) => u.tenantId === tenantId && u.featureCode === featureCode)
        .reduce((acc, u) => acc + u.unitsConsumed, 0);
    },
  };

  const authDeps: Partial<ProdAuthDeps> = {
    findApiKeyByHash: async (hash) => {
      if (hash === hashApiKey(TENANT_A_KEY)) {
        return {
          id: "k-a-1",
          tenantId: "tenant-a",
          actorId: "actor-a",
          roles: ["member"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      if (hash === hashApiKey(TENANT_A_VIEWER_KEY)) {
        return {
          id: "k-a-2",
          tenantId: "tenant-a",
          actorId: "actor-a-viewer",
          roles: ["viewer"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      if (hash === hashApiKey(TENANT_B_KEY)) {
        return {
          id: "k-b-1",
          tenantId: "tenant-b",
          actorId: "actor-b",
          roles: ["member"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      return null;
    },
    getSessionFn: async () => null,
  };

  const resilience = new TenantResilienceController(5, 30_000, 15_000, rateLimitCapacity, 0);
  const deps: F09HandlerDeps = {
    repo,
    usageLedger,
    authDeps,
    resilience,
    hmacKey: TEST_HMAC_KEY,
  };
  return { deps, resilience, usageLedger };
}

const VALID_ALLOW_PAYLOAD = {
  check: {
    subjectType: "user",
    subjectId: "alice",
    relation: "viewer",
    objectType: "document",
    objectId: "doc-100",
  },
  tuples: [
    {
      tenantId: "tenant-a",
      objectType: "document",
      objectId: "doc-100",
      relation: "viewer",
      subjectType: "group",
      subjectId: "eng-core",
      subjectRelation: "member",
    },
    {
      tenantId: "tenant-a",
      objectType: "group",
      objectId: "eng-core",
      relation: "member",
      subjectType: "user",
      subjectId: "alice",
    },
  ],
  outboxEvents: [
    {
      eventId: "evt-1",
      aggregateId: "doc-100",
      eventType: "rebac.tuple.written",
      attempts: 1,
      maxAttempts: 5,
    },
    {
      eventId: "evt-dlq",
      aggregateId: "doc-100",
      eventType: "rebac.tuple.written",
      attempts: 5,
      maxAttempts: 5,
      lastError: "downstream timeout",
    },
  ],
  slaWindow: {
    totalRequests: 20_000,
    failedRequests: 4,
    p95LatencyMs: 22,
    targetAvailabilityPct: 99.95,
  },
};

describe("R06-F09 R22 Authzed ReBAC & Tenant Isolation (100% production suite)", () => {
  it("exports ONLY valid Next.js route symbols on both dedicated and roadmap slug routes", () => {
    const valid = new Set(["GET", "POST", "PATCH", "DELETE", "runtime"]);
    for (const mod of [
      shortCollectionRoute,
      shortItemRoute,
      shortStreamRoute,
      slugCollectionRoute,
      slugItemRoute,
      slugStreamRoute,
    ]) {
      for (const key of Object.keys(mod)) {
        expect(valid.has(key)).toBe(true);
      }
      expect(mod.runtime).toBe("nodejs");
    }
  });

  it("rejects unauthenticated and spoofed-header requests with 401 and viewer writes with 403", async () => {
    const { deps } = createTestHarness();

    const spoofed = new NextRequest("https://app.example.com/api/v2/prod/rebac-isolation", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "tenant-a",
        "x-actor-roles": "owner",
      },
      body: JSON.stringify(VALID_ALLOW_PAYLOAD),
    });
    expect((await handleF09Create(spoofed, deps)).status).toBe(401);

    const viewerWrite = new NextRequest("https://app.example.com/api/v2/prod/rebac-isolation", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": TENANT_A_VIEWER_KEY,
      },
      body: JSON.stringify(VALID_ALLOW_PAYLOAD),
    });
    expect((await handleF09Create(viewerWrite, deps)).status).toBe(403);
  });

  it("rejects malformed JSON and Zod validation errors with 400", async () => {
    const { deps } = createTestHarness();

    const badJson = new NextRequest("https://app.example.com/api/v2/prod/rebac-isolation", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_KEY },
      body: "{invalid-json",
    });
    expect((await handleF09Create(badJson, deps)).status).toBe(400);

    const badSchema = new NextRequest("https://app.example.com/api/v2/prod/rebac-isolation", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_KEY },
      body: JSON.stringify({ check: { subjectType: "" } }),
    });
    expect((await handleF09Create(badSchema, deps)).status).toBe(400);
  });

  it("evaluates ReBAC direct ALLOW, DENY, transitive userset grant, cycle protection, and cross-tenant boundary DENY", () => {
    const directTuples: RelationshipTuple[] = [
      {
        tenantId: "tenant-a",
        objectType: "document",
        objectId: "doc-1",
        relation: "editor",
        subjectType: "user",
        subjectId: "alice",
      },
    ];
    const directAllow = evaluateRebacGraph(
      "tenant-a",
      {
        subjectType: "user",
        subjectId: "alice",
        relation: "editor",
        objectType: "document",
        objectId: "doc-1",
      },
      directTuples,
    );
    expect(directAllow.decision).toBe("ALLOW");
    expect(directAllow.reason).toBe("DIRECT_TUPLE_GRANT");

    const directDeny = evaluateRebacGraph(
      "tenant-a",
      {
        subjectType: "user",
        subjectId: "bob",
        relation: "editor",
        objectType: "document",
        objectId: "doc-1",
      },
      directTuples,
    );
    expect(directDeny.decision).toBe("DENY");

    const transitiveTuples: RelationshipTuple[] = [
      {
        tenantId: "tenant-a",
        objectType: "document",
        objectId: "doc-2",
        relation: "viewer",
        subjectType: "group",
        subjectId: "platform",
        subjectRelation: "member",
      },
      {
        tenantId: "tenant-a",
        objectType: "group",
        objectId: "platform",
        relation: "member",
        subjectType: "team",
        subjectId: "sre",
        subjectRelation: "member",
      },
      {
        tenantId: "tenant-a",
        objectType: "team",
        objectId: "sre",
        relation: "member",
        subjectType: "user",
        subjectId: "carol",
      },
    ];
    const transitiveAllow = evaluateRebacGraph(
      "tenant-a",
      {
        subjectType: "user",
        subjectId: "carol",
        relation: "viewer",
        objectType: "document",
        objectId: "doc-2",
      },
      transitiveTuples,
    );
    expect(transitiveAllow.decision).toBe("ALLOW");
    expect(transitiveAllow.reason).toBe("TRANSITIVE_USERSET_GRANT");
    expect(transitiveAllow.matchedPath.length).toBe(4);

    // Cycle protection terminates cleanly with DENY
    const cyclicTuples: RelationshipTuple[] = [
      {
        tenantId: "tenant-a",
        objectType: "group",
        objectId: "g1",
        relation: "member",
        subjectType: "group",
        subjectId: "g2",
        subjectRelation: "member",
      },
      {
        tenantId: "tenant-a",
        objectType: "group",
        objectId: "g2",
        relation: "member",
        subjectType: "group",
        subjectId: "g1",
        subjectRelation: "member",
      },
    ];
    const cyclicEval = evaluateRebacGraph(
      "tenant-a",
      {
        subjectType: "user",
        subjectId: "dave",
        relation: "member",
        objectType: "group",
        objectId: "g1",
      },
      cyclicTuples,
    );
    expect(cyclicEval.decision).toBe("DENY");
    expect(cyclicEval.cyclesProtected).toBeGreaterThanOrEqual(1);

    // Cross-tenant tuple traversal is strictly rejected
    const crossTenantTuples: RelationshipTuple[] = [
      {
        tenantId: "tenant-a",
        objectType: "document",
        objectId: "doc-secret",
        relation: "viewer",
        subjectType: "group",
        subjectId: "shared-group",
        subjectRelation: "member",
      },
      {
        tenantId: "tenant-b",
        objectType: "group",
        objectId: "shared-group",
        relation: "member",
        subjectType: "user",
        subjectId: "eve",
      },
    ];
    const crossTenantEval = evaluateRebacGraph(
      "tenant-a",
      {
        subjectType: "user",
        subjectId: "eve",
        relation: "viewer",
        objectType: "document",
        objectId: "doc-secret",
      },
      crossTenantTuples,
    );
    expect(crossTenantEval.decision).toBe("DENY");
    expect(crossTenantEval.crossTenantTuplesRejected).toBe(1);
    expect(crossTenantEval.crossTenantBoundaryViolation).toBe(true);

    // Explicit cross-tenant target objectTenantId is denied immediately
    const explicitCrossTenant = evaluateRebacGraph(
      "tenant-a",
      {
        subjectType: "user",
        subjectId: "alice",
        relation: "editor",
        objectType: "document",
        objectId: "doc-1",
        objectTenantId: "tenant-b",
      },
      directTuples,
    );
    expect(explicitCrossTenant.decision).toBe("DENY");
    expect(explicitCrossTenant.reason).toBe("CROSS_TENANT_BOUNDARY_VIOLATION");
  });

  it("computes deterministic zedToken digests independent of input tuple ordering and foreign-tenant noise", () => {
    const t1: RelationshipTuple = {
      tenantId: "tenant-a",
      objectType: "document",
      objectId: "doc-1",
      relation: "viewer",
      subjectType: "user",
      subjectId: "alice",
    };
    const t2: RelationshipTuple = {
      tenantId: "tenant-a",
      objectType: "document",
      objectId: "doc-2",
      relation: "owner",
      subjectType: "user",
      subjectId: "bob",
    };
    const foreign: RelationshipTuple = {
      tenantId: "tenant-b",
      objectType: "document",
      objectId: "doc-9",
      relation: "owner",
      subjectType: "user",
      subjectId: "mallory",
    };

    const tokenA = computeZedToken("tenant-a", [t1, t2]);
    const tokenB = computeZedToken("tenant-a", [t2, foreign, t1]);
    const tokenC = computeZedToken("tenant-a", [t1]);

    expect(tokenA).toMatch(/^zt_v1_[0-9a-f]{32}$/);
    expect(tokenA).toBe(tokenB);
    expect(tokenA).not.toBe(tokenC);
  });

  it("evaluates sliding-window circuit breaker (5 failures / 30s), outbox replay plan, and 99.95% SLA telemetry", () => {
    const now = 1_700_000_050_000;
    const closed = evaluateCircuitBreakerWindow(
      [now - 40_000, now - 25_000, now - 10_000, now - 5_000, now - 1_000],
      now,
    );
    expect(closed.state).toBe("CLOSED");
    expect(closed.recentFailuresInWindow).toBe(4);
    expect(closed.tripped).toBe(false);

    const open = evaluateCircuitBreakerWindow(
      [now - 29_000, now - 20_000, now - 10_000, now - 5_000, now - 1_000],
      now,
    );
    expect(open.state).toBe("OPEN");
    expect(open.recentFailuresInWindow).toBe(5);
    expect(open.tripped).toBe(true);

    const replay = planOutboxReplay([
      { eventId: "e-2", aggregateId: "a1", eventType: "t", attempts: 2, maxAttempts: 5 },
      { eventId: "e-1", aggregateId: "a1", eventType: "t", attempts: 0, maxAttempts: 5 },
      { eventId: "e-dead", aggregateId: "a1", eventType: "t", attempts: 5, maxAttempts: 5 },
    ]);
    expect(replay.totalPending).toBe(3);
    expect(replay.replayBatch.map((x) => x.eventId)).toEqual(["e-1", "e-2"]);
    expect(replay.replayBatch[0].backoffMs).toBe(250);
    expect(replay.replayBatch[1].backoffMs).toBe(1000);
    expect(replay.deadLetterEventIds).toEqual(["e-dead"]);

    const okSla = computeAvailabilitySla({
      totalRequests: 10_000,
      failedRequests: 4,
      p95LatencyMs: 25,
      targetAvailabilityPct: 99.95,
    });
    expect(okSla.slaCompliant).toBe(true);
    expect(okSla.observedAvailabilityPct).toBe(99.96);

    const breachedSla = computeAvailabilitySla({
      totalRequests: 10_000,
      failedRequests: 20,
      p95LatencyMs: 90,
      targetAvailabilityPct: 99.95,
    });
    expect(breachedSla.slaCompliant).toBe(false);
    expect(breachedSla.burnRate).toBe(4);
  });

  it("supports idempotency (201/200/409), optimistic PATCH (200/409), chained audit checksum, CloudEvents 1.0, SSE stream, soft-DELETE blocking resurrection (404), immutable usage ledger, and cross-tenant IDOR 404", async () => {
    const { deps, usageLedger } = createTestHarness();

    const makeCreateReq = (body: unknown = VALID_ALLOW_PAYLOAD) =>
      new NextRequest("https://app.example.com/api/v2/prod/rebac-isolation", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": TENANT_A_KEY,
          "idempotency-key": "idem-f09-1",
        },
        body: JSON.stringify(body),
      });

    const rCreate = await handleF09Create(makeCreateReq(), deps);
    expect(rCreate.status).toBe(201);
    const createdBody = (await rCreate.json()) as {
      record: RebacIncidentRow;
      event: { specversion: string; type: string; datacontenttype: string };
    };
    const id = createdBody.record.id;
    expect(createdBody.record.version).toBe(1);
    expect(createdBody.record.decision).toBe("ALLOW");
    expect(createdBody.record.zedToken).toMatch(/^zt_v1_/);
    expect(createdBody.event.specversion).toBe("1.0");
    expect(createdBody.event.type).toBe(F09_EVENT_TYPE);
    expect(createdBody.event.datacontenttype).toBe("application/json");

    // Idempotency replay -> 200
    const rReplay = await handleF09Create(makeCreateReq(), deps);
    expect(rReplay.status).toBe(200);
    expect(rReplay.headers.get("x-idempotency-replayed")).toBe("true");

    // Idempotency conflict -> 409
    const rConflict = await handleF09Create(
      makeCreateReq({ ...VALID_ALLOW_PAYLOAD, consistencyMode: "fully_consistent" }),
      deps,
    );
    expect(rConflict.status).toBe(409);

    // Cross-tenant IDOR blocked with 404 across GET, PATCH, DELETE, STREAM
    const crossGet = new NextRequest(`https://app.example.com/api/v2/prod/rebac-isolation/${id}`, {
      headers: { "x-api-key": TENANT_B_KEY },
    });
    expect((await handleF09Get(crossGet, id, deps)).status).toBe(404);

    const crossPatch = new NextRequest(`https://app.example.com/api/v2/prod/rebac-isolation/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": TENANT_B_KEY },
      body: JSON.stringify({ expectedVersion: 1, consistencyMode: "fully_consistent" }),
    });
    expect((await handleF09Patch(crossPatch, id, deps)).status).toBe(404);

    const crossDelete = new NextRequest(`https://app.example.com/api/v2/prod/rebac-isolation/${id}`, {
      method: "DELETE",
      headers: { "x-api-key": TENANT_B_KEY },
    });
    expect((await handleF09Delete(crossDelete, id, deps)).status).toBe(404);

    const crossStream = new NextRequest(
      `https://app.example.com/api/v2/prod/rebac-isolation/${id}/stream`,
      { headers: { "x-api-key": TENANT_B_KEY } },
    );
    expect((await handleF09Stream(crossStream, id, deps)).status).toBe(404);

    // Optimistic PATCH with stale expectedVersion -> 409
    const stalePatch = new NextRequest(`https://app.example.com/api/v2/prod/rebac-isolation/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_KEY },
      body: JSON.stringify({ expectedVersion: 99, consistencyMode: "fully_consistent" }),
    });
    expect((await handleF09Patch(stalePatch, id, deps)).status).toBe(409);

    // Optimistic PATCH with matching expectedVersion -> 200 and chained checksum valid
    const okPatch = new NextRequest(`https://app.example.com/api/v2/prod/rebac-isolation/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_KEY },
      body: JSON.stringify({ expectedVersion: 1, consistencyMode: "fully_consistent" }),
    });
    const rPatch = await handleF09Patch(okPatch, id, deps);
    expect(rPatch.status).toBe(200);
    const patchBody = (await rPatch.json()) as { record: RebacIncidentRow };
    expect(patchBody.record.version).toBe(2);
    expect(
      verifyChainedAuditChecksum(
        patchBody.record.auditChecksum,
        createdBody.record.auditChecksum,
        "tenant-a",
        patchBody.record.status,
        computePayloadHash(patchBody.record.payloadJson),
        TEST_HMAC_KEY,
      ),
    ).toBe(true);

    // SSE stream emits CloudEvents 1.0 frames
    const streamReq = new NextRequest(
      `https://app.example.com/api/v2/prod/rebac-isolation/${id}/stream`,
      { headers: { "x-api-key": TENANT_A_KEY } },
    );
    const rStream = await handleF09Stream(streamReq, id, deps);
    expect(rStream.status).toBe(200);
    expect(rStream.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await rStream.text();
    expect(sseText).toContain(F09_EVENT_TYPE);
    expect(sseText).toContain("CHECKPOINT_VERIFIED");
    expect(sseText).toContain(patchBody.record.zedToken);

    // Immutable usage ledger: DELETE never refunds usage
    const usageBefore = await usageLedger.sumUsage("tenant-a", F09_FEATURE_CODE);
    expect(usageBefore).toBe(2);

    const delReq = new NextRequest(`https://app.example.com/api/v2/prod/rebac-isolation/${id}`, {
      method: "DELETE",
      headers: { "x-api-key": TENANT_A_KEY },
    });
    const rDel = await handleF09Delete(delReq, id, deps);
    expect(rDel.status).toBe(200);
    const delBody = (await rDel.json()) as { deleted: boolean; usageRefunded: boolean };
    expect(delBody.deleted).toBe(true);
    expect(delBody.usageRefunded).toBe(false);
    expect(await usageLedger.sumUsage("tenant-a", F09_FEATURE_CODE)).toBe(2);

    // GET after soft-delete -> 404
    const getAfterDel = new NextRequest(`https://app.example.com/api/v2/prod/rebac-isolation/${id}`, {
      headers: { "x-api-key": TENANT_A_KEY },
    });
    expect((await handleF09Get(getAfterDel, id, deps)).status).toBe(404);

    // Soft-delete resurrection via idempotency-key MUST return 404 (even with different payload)
    expect((await handleF09Create(makeCreateReq(), deps)).status).toBe(404);
    expect(
      (
        await handleF09Create(
          makeCreateReq({ ...VALID_ALLOW_PAYLOAD, consistencyMode: "minimize_latency" }),
          deps,
        )
      ).status,
    ).toBe(404);
  });

  it("enforces degraded fail-closed fallback (<500ms) and per-tenant 429 rate limiting", async () => {
    const { deps, resilience } = createTestHarness(3);
    resilience.setDegraded("tenant-a", true);

    const req = (key: string) =>
      new NextRequest("https://app.example.com/api/v2/prod/rebac-isolation", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": TENANT_A_KEY,
          "idempotency-key": key,
        },
        body: JSON.stringify(VALID_ALLOW_PAYLOAD),
      });

    const start = performance.now();
    const r1 = await handleF09Create(req("deg-1"), deps);
    const elapsed = performance.now() - start;
    expect(r1.status).toBe(201);
    expect(elapsed).toBeLessThan(500);
    const b1 = (await r1.json()) as { record: RebacIncidentRow };
    expect(b1.record.degradedFallbackUsed).toBe(true);
    expect(b1.record.decision).toBe("DENY");
    expect(b1.record.status).toBe("DEGRADED_DENIED");

    // Exhaust 3-token bucket -> 4th returns 429
    expect((await handleF09Create(req("deg-2"), deps)).status).toBe(201);
    expect((await handleF09Create(req("deg-3"), deps)).status).toBe(201);
    expect((await handleF09Create(req("deg-4"), deps)).status).toBe(429);

    const listReq = new NextRequest("https://app.example.com/api/v2/prod/rebac-isolation", {
      headers: { "x-api-key": TENANT_A_KEY },
    });
    const listRes = await handleF09List(listReq, deps);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as { degraded: boolean; items: RebacIncidentRow[] };
    expect(listBody.degraded).toBe(true);
    expect(listBody.items.length).toBe(3);
  });
});

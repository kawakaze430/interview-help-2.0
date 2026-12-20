import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import * as shortCollectionRoute from "@/app/api/v2/prod/coach-review/route";
import * as shortItemRoute from "@/app/api/v2/prod/coach-review/[id]/route";
import * as shortStreamRoute from "@/app/api/v2/prod/coach-review/[id]/stream/route";
import * as slugCollectionRoute from "@/app/api/v2/interview_help_2_0/coach-collaborative-review-mode/route";
import * as slugItemRoute from "@/app/api/v2/interview_help_2_0/coach-collaborative-review-mode/[id]/route";
import * as slugStreamRoute from "@/app/api/v2/interview_help_2_0/coach-collaborative-review-mode/[id]/stream/route";
import { hashApiKey, type ProdAuthDeps } from "@/lib/auth/prod-guard";
import {
  TenantResilienceController,
  verifyChainedAuditChecksum,
} from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { CoachReviewRow } from "@/lib/prod/batch02-repositories";
import {
  F08_EVENT_TYPE,
  F08_FEATURE_CODE,
  handleF08Create,
  handleF08Delete,
  handleF08Get,
  handleF08List,
  handleF08Patch,
  handleF08Stream,
  type CoachReviewRepo,
  type CoachReviewResult,
  type F08HandlerDeps,
} from "@/lib/prod/f08-coach-review";

const TEST_HMAC_KEY = new Uint8Array(32).fill(11);
const COACH_API_KEY = "ih2_f08_coach_key";
const VIEWER_API_KEY = "ih2_f08_viewer_key";
const TENANT_B_API_KEY = "ih2_f08_tenant_b_key";

function createTestHarness() {
  const rows: CoachReviewRow[] = [];
  const usageRows: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];
  let seq = 1;

  const repo: CoachReviewRepo = {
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
    async create(
      input: CreateStateInput & { readonly abiVersion: string; readonly isolateQuotaMs: number },
    ) {
      const now = new Date();
      const row: CoachReviewRow = {
        id: `f08_${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        abiVersion: input.abiVersion,
        isolateQuotaMs: input.isolateQuotaMs,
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
      input: UpdateStateInput & { readonly abiVersion?: string; readonly isolateQuotaMs?: number },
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
      const next: CoachReviewRow = {
        ...prev,
        status: input.status,
        payloadHash: input.payloadHash,
        abiVersion: input.abiVersion ?? prev.abiVersion,
        isolateQuotaMs: input.isolateQuotaMs ?? prev.isolateQuotaMs,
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
      if (hash === hashApiKey(COACH_API_KEY)) {
        return {
          id: "k-coach",
          tenantId: "tenant-a",
          actorId: "coach-1",
          roles: ["coach"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      if (hash === hashApiKey(VIEWER_API_KEY)) {
        return {
          id: "k-viewer",
          tenantId: "tenant-a",
          actorId: "viewer-1",
          roles: ["viewer"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      if (hash === hashApiKey(TENANT_B_API_KEY)) {
        return {
          id: "k-tenant-b",
          tenantId: "tenant-b",
          actorId: "coach-b",
          roles: ["coach"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      return null;
    },
    getSessionFn: async () => null,
  };

  const resilience = new TenantResilienceController(5, 30_000, 15_000, 3, 0);
  const deps: F08HandlerDeps = {
    repo,
    usageLedger,
    authDeps,
    resilience,
    hmacKey: TEST_HMAC_KEY,
  };
  return { deps, resilience, usageLedger };
}

const VALID_PAYLOAD = {
  candidateId: "cand-101",
  dossierRef: "dossier#2026-q4-staff-eng",
  pluginId: "star-rubric-lens",
  abiVersion: "v2",
  capabilities: ["resume:read", "dossier:read", "rubric:score", "annotation:write"],
  isolateQuotaMs: 15,
  memoryMb: 32,
  annotations: [
    {
      id: "ann-1",
      lineNumber: 14,
      section: "experience",
      coachId: "coach-1",
      comment: "Quantify latency drop in p99 metrics.",
      severity: "suggestion",
    },
  ],
  rubricScores: [
    {
      coachId: "coach-1",
      situation: 4,
      task: 5,
      action: 5,
      result: 4,
      impact: 5,
    },
  ],
  approvals: [
    { coachId: "coach-1", decision: "request_changes", revision: 1 },
    { coachId: "coach-1", decision: "approve", revision: 2 },
  ],
};

describe("R06-F08 Coach Collaborative Review Mode (100% production suite)", () => {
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
    }
  });

  it("rejects unauthenticated and spoofed-header requests with 401 and viewer writes with 403", async () => {
    const { deps } = createTestHarness();

    const spoofed = new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "tenant-a",
        "x-actor-roles": "owner",
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    expect((await handleF08Create(spoofed, deps)).status).toBe(401);

    const viewerWrite = new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": VIEWER_API_KEY,
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    expect((await handleF08Create(viewerWrite, deps)).status).toBe(403);
  });

  it("rejects malformed JSON, Zod errors, unsupported ABI versions, forbidden capabilities, and exceeded quotas", async () => {
    const { deps } = createTestHarness();
    const highLimitDeps: F08HandlerDeps = {
      ...deps,
      resilience: new TenantResilienceController(5, 30_000, 15_000, 20, 0),
    };

    const badJson = new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": COACH_API_KEY },
      body: "{malformed",
    });
    expect((await handleF08Create(badJson, highLimitDeps)).status).toBe(400);

    const zodFail = new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": COACH_API_KEY },
      body: JSON.stringify({ candidateId: "" }),
    });
    expect((await handleF08Create(zodFail, highLimitDeps)).status).toBe(400);

    const badAbi = new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": COACH_API_KEY },
      body: JSON.stringify({ ...VALID_PAYLOAD, abiVersion: "v99" }),
    });
    const rAbi = await handleF08Create(badAbi, highLimitDeps);
    expect(rAbi.status).toBe(400);
    const abiBody = (await rAbi.json()) as { error: { code: string } };
    expect(abiBody.error.code).toBe("UNSUPPORTED_ABI_VERSION");

    const badCap = new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": COACH_API_KEY },
      body: JSON.stringify({
        ...VALID_PAYLOAD,
        capabilities: ["resume:read", "network:egress", "fs:write"],
      }),
    });
    const rCap = await handleF08Create(badCap, highLimitDeps);
    expect(rCap.status).toBe(403);
    const capBody = (await rCap.json()) as { error: { code: string } };
    expect(capBody.error.code).toBe("CAPABILITY_DENIED");

    const badCpuQuota = new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": COACH_API_KEY },
      body: JSON.stringify({ ...VALID_PAYLOAD, isolateQuotaMs: 25 }),
    });
    const rCpu = await handleF08Create(badCpuQuota, highLimitDeps);
    expect(rCpu.status).toBe(400);
    expect(((await rCpu.json()) as { error: { code: string } }).error.code).toBe("QUOTA_EXCEEDED");

    const badRamQuota = new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": COACH_API_KEY },
      body: JSON.stringify({ ...VALID_PAYLOAD, memoryMb: 128 }),
    });
    const rRam = await handleF08Create(badRamQuota, highLimitDeps);
    expect(rRam.status).toBe(400);
    expect(((await rRam.json()) as { error: { code: string } }).error.code).toBe("QUOTA_EXCEEDED");
  });

  it("contains plugin faults in an isolated error envelope without crashing the host", async () => {
    const { deps } = createTestHarness();
    const req = new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": COACH_API_KEY,
        "idempotency-key": "idem-f08-fault",
      },
      body: JSON.stringify({ ...VALID_PAYLOAD, simulatePluginFault: true }),
    });

    const res = await handleF08Create(req, deps);
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      record: { status: string; resultJson: CoachReviewResult };
    };
    expect(body.record.status).toBe("CONTAINED_FAULT");
    expect(body.record.resultJson.isolatedErrorEnvelope).not.toBeNull();
    expect(body.record.resultJson.isolatedErrorEnvelope?.contained).toBe(true);
    expect(body.record.resultJson.isolatedErrorEnvelope?.hostProcessImpacted).toBe(false);
    expect(body.record.resultJson.isolatedErrorEnvelope?.failedHook).toBe("rubric_score");
  });

  it("supports idempotent create (201/200/409), optimistic PATCH (200/409), chained audit checksum, cross-tenant IDOR 404, SSE stream, and soft-DELETE blocking resurrection without usage refund", async () => {
    const { deps, usageLedger } = createTestHarness();
    const highLimitDeps: F08HandlerDeps = {
      ...deps,
      resilience: new TenantResilienceController(5, 30_000, 15_000, 20, 0),
    };

    const createReq = () =>
      new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": COACH_API_KEY,
          "idempotency-key": "idem-f08-1",
        },
        body: JSON.stringify(VALID_PAYLOAD),
      });

    const rCreate = await handleF08Create(createReq(), highLimitDeps);
    expect(rCreate.status).toBe(201);
    const createdBody = (await rCreate.json()) as {
      record: CoachReviewRow;
      event: { specversion: string; type: string };
    };
    const id = createdBody.record.id;
    expect(createdBody.record.version).toBe(1);
    expect(createdBody.record.abiVersion).toBe("v2");
    expect(createdBody.record.isolateQuotaMs).toBe(15);
    expect(createdBody.event.specversion).toBe("1.0");
    expect(createdBody.event.type).toBe(F08_EVENT_TYPE);
    const initialResult = createdBody.record.resultJson as CoachReviewResult;
    expect(initialResult.consensus.status).toBe("APPROVED");
    expect(initialResult.rubricSummary.compositeScore).toBe(92);
    expect(
      verifyChainedAuditChecksum(
        createdBody.record.auditChecksum,
        "GENESIS",
        "tenant-a",
        createdBody.record.status,
        createdBody.record.payloadHash,
        TEST_HMAC_KEY,
      ),
    ).toBe(true);

    // Identical payload replay -> 200
    const rReplay = await handleF08Create(createReq(), highLimitDeps);
    expect(rReplay.status).toBe(200);
    expect(rReplay.headers.get("x-idempotency-replayed")).toBe("true");

    // Different payload with same key -> 409
    const conflictReq = new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": COACH_API_KEY,
        "idempotency-key": "idem-f08-1",
      },
      body: JSON.stringify({ ...VALID_PAYLOAD, abiVersion: "v1" }),
    });
    expect((await handleF08Create(conflictReq, highLimitDeps)).status).toBe(409);

    // Cross-tenant IDOR checks -> 404 on GET, PATCH, DELETE, STREAM
    const tenantBGet = new NextRequest(`https://app.example.com/api/v2/prod/coach-review/${id}`, {
      headers: { "x-api-key": TENANT_B_API_KEY },
    });
    expect((await handleF08Get(tenantBGet, id, highLimitDeps)).status).toBe(404);

    const tenantBPatch = new NextRequest(`https://app.example.com/api/v2/prod/coach-review/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": TENANT_B_API_KEY },
      body: JSON.stringify({ expectedVersion: 1, isolateQuotaMs: 12 }),
    });
    expect((await handleF08Patch(tenantBPatch, id, highLimitDeps)).status).toBe(404);

    const tenantBDelete = new NextRequest(`https://app.example.com/api/v2/prod/coach-review/${id}`, {
      method: "DELETE",
      headers: { "x-api-key": TENANT_B_API_KEY },
    });
    expect((await handleF08Delete(tenantBDelete, id, highLimitDeps)).status).toBe(404);

    const tenantBStream = new NextRequest(
      `https://app.example.com/api/v2/prod/coach-review/${id}/stream`,
      { headers: { "x-api-key": TENANT_B_API_KEY } },
    );
    expect((await handleF08Stream(tenantBStream, id, highLimitDeps)).status).toBe(404);

    // Optimistic PATCH with stale expectedVersion -> 409
    const stalePatch = new NextRequest(`https://app.example.com/api/v2/prod/coach-review/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": COACH_API_KEY },
      body: JSON.stringify({ expectedVersion: 99, isolateQuotaMs: 10 }),
    });
    expect((await handleF08Patch(stalePatch, id, highLimitDeps)).status).toBe(409);

    // Optimistic PATCH with valid expectedVersion -> 200, version 2, chained checksum verified
    const okPatch = new NextRequest(`https://app.example.com/api/v2/prod/coach-review/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": COACH_API_KEY },
      body: JSON.stringify({
        expectedVersion: 1,
        abiVersion: "v1",
        annotations: [
          ...VALID_PAYLOAD.annotations,
          {
            id: "ann-2",
            lineNumber: 22,
            section: "impact",
            coachId: "coach-2",
            comment: "Missing baseline metric for revenue lift.",
            severity: "blocker",
          },
        ],
      }),
    });
    const rPatch = await handleF08Patch(okPatch, id, highLimitDeps);
    expect(rPatch.status).toBe(200);
    const patchBody = (await rPatch.json()) as { record: CoachReviewRow };
    expect(patchBody.record.version).toBe(2);
    expect(patchBody.record.abiVersion).toBe("v1");
    expect((patchBody.record.resultJson as CoachReviewResult).consensus.status).toBe("BLOCKED");
    expect(
      verifyChainedAuditChecksum(
        patchBody.record.auditChecksum,
        createdBody.record.auditChecksum,
        "tenant-a",
        patchBody.record.status,
        patchBody.record.payloadHash,
        TEST_HMAC_KEY,
      ),
    ).toBe(true);

    // SSE stream emits CloudEvents 1.0
    const streamReq = new NextRequest(
      `https://app.example.com/api/v2/prod/coach-review/${id}/stream`,
      { headers: { "x-api-key": COACH_API_KEY } },
    );
    const rStream = await handleF08Stream(streamReq, id, highLimitDeps);
    expect(rStream.status).toBe(200);
    expect(rStream.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await rStream.text();
    expect(sseText).toContain(F08_EVENT_TYPE);
    expect(sseText).toContain("CHECKPOINT_VERIFIED");

    // Soft-delete -> 200, usage ledger NEVER refunded, resurrection blocked with 404 (even on payload mismatch)
    const usageBefore = await usageLedger.sumUsage("tenant-a", F08_FEATURE_CODE);
    expect(usageBefore).toBe(2);

    const delReq = new NextRequest(`https://app.example.com/api/v2/prod/coach-review/${id}`, {
      method: "DELETE",
      headers: { "x-api-key": COACH_API_KEY },
    });
    expect((await handleF08Delete(delReq, id, highLimitDeps)).status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F08_FEATURE_CODE)).toBe(2);

    const getAfterDel = new NextRequest(`https://app.example.com/api/v2/prod/coach-review/${id}`, {
      headers: { "x-api-key": COACH_API_KEY },
    });
    expect((await handleF08Get(getAfterDel, id, highLimitDeps)).status).toBe(404);

    // Re-POST with deleted idempotency key & DIFFERENT payload MUST return 404 (not 409)
    const resurrectDifferentPayload = new NextRequest(
      "https://app.example.com/api/v2/prod/coach-review",
      {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": COACH_API_KEY,
          "idempotency-key": "idem-f08-1",
        },
        body: JSON.stringify({ ...VALID_PAYLOAD, candidateId: "cand-999" }),
      },
    );
    expect((await handleF08Create(resurrectDifferentPayload, highLimitDeps)).status).toBe(404);
  });

  it("enforces per-tenant degraded fallback (<500ms), 429 rate limiting, and list endpoint", async () => {
    const { deps, resilience } = createTestHarness();
    resilience.setDegraded("tenant-a", true);

    const req = (k: string) =>
      new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": COACH_API_KEY,
          "idempotency-key": k,
        },
        body: JSON.stringify(VALID_PAYLOAD),
      });

    const start = performance.now();
    const r1 = await handleF08Create(req("deg-1"), deps);
    const elapsed = performance.now() - start;
    expect(r1.status).toBe(201);
    expect(elapsed).toBeLessThan(500);
    const b1 = (await r1.json()) as { record: CoachReviewRow };
    expect(b1.record.degradedFallbackUsed).toBe(true);
    expect(b1.record.status).toBe("DEGRADED_COMPLETED");

    // Exhaust 3-token bucket -> 4th returns 429
    expect((await handleF08Create(req("deg-2"), deps)).status).toBe(201);
    expect((await handleF08Create(req("deg-3"), deps)).status).toBe(201);
    expect((await handleF08Create(req("deg-4"), deps)).status).toBe(429);

    const listReq = new NextRequest("https://app.example.com/api/v2/prod/coach-review", {
      headers: { "x-api-key": COACH_API_KEY },
    });
    const listRes = await handleF08List(listReq, deps);
    expect(listRes.status).toBe(200);
    const listBody = (await listRes.json()) as {
      feature: string;
      degraded: boolean;
      items: CoachReviewRow[];
    };
    expect(listBody.feature).toBe(F08_FEATURE_CODE);
    expect(listBody.degraded).toBe(true);
    expect(listBody.items.length).toBe(3);
  });
});

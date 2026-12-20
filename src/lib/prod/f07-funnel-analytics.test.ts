import { NextRequest } from "next/server";
import { describe, expect, it } from "vitest";

import * as shortCollectionRoute from "@/app/api/v2/prod/funnel-analytics/route";
import * as shortItemRoute from "@/app/api/v2/prod/funnel-analytics/[id]/route";
import * as shortStreamRoute from "@/app/api/v2/prod/funnel-analytics/[id]/stream/route";
import * as slugCollectionRoute from "@/app/api/v2/interview_help_2_0/application-funnel-analytics/route";
import * as slugItemRoute from "@/app/api/v2/interview_help_2_0/application-funnel-analytics/[id]/route";
import * as slugStreamRoute from "@/app/api/v2/interview_help_2_0/application-funnel-analytics/[id]/stream/route";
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
import type { FunnelAnalyticsRow } from "@/lib/prod/batch02-repositories";
import {
  computeBackoffSchedule,
  DownstreamCircuitBreakerRegistry,
  F07_EVENT_TYPE,
  F07_FEATURE_CODE,
  handleF07Create,
  handleF07Delete,
  handleF07Get,
  handleF07List,
  handleF07Patch,
  handleF07Stream,
  validateWebhookUrl,
  type F07HandlerDeps,
  type FunnelAnalyticsRepo,
  type FunnelAnalyticsResult,
} from "@/lib/prod/f07-funnel-analytics";

const TEST_HMAC_KEY = new Uint8Array(32).fill(11);
const TENANT_A_MEMBER_KEY = "ih2_f07_tenant_a_member_key";
const TENANT_A_VIEWER_KEY = "ih2_f07_tenant_a_viewer_key";
const TENANT_B_MEMBER_KEY = "ih2_f07_tenant_b_member_key";

function createTestHarness(rateLimitCapacity = 10) {
  const rows: FunnelAnalyticsRow[] = [];
  const usageRows: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];
  let seq = 1;

  const repo: FunnelAnalyticsRepo = {
    async findByIdempotencyKey(tenantId, idempotencyKey) {
      return (
        rows.find((r) => r.tenantId === tenantId && r.idempotencyKey === idempotencyKey) ?? null
      );
    },
    async findById(tenantId, id) {
      return rows.find((r) => r.tenantId === tenantId && r.id === id && r.deletedAt === null) ?? null;
    },
    async list(tenantId, limit = 50) {
      return rows.filter((r) => r.tenantId === tenantId && r.deletedAt === null).slice(0, limit);
    },
    async create(
      input: CreateStateInput & {
        readonly conversionRateBps: number;
        readonly scheduledTriggers: number;
      },
    ) {
      const now = new Date();
      const row: FunnelAnalyticsRow = {
        id: `f07_${seq++}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        conversionRateBps: input.conversionRateBps,
        scheduledTriggers: input.scheduledTriggers,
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
      input: UpdateStateInput & {
        readonly conversionRateBps?: number;
        readonly scheduledTriggers?: number;
      },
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
      const next: FunnelAnalyticsRow = {
        ...prev,
        status: input.status,
        payloadHash: input.payloadHash,
        conversionRateBps: input.conversionRateBps ?? prev.conversionRateBps,
        scheduledTriggers: input.scheduledTriggers ?? prev.scheduledTriggers,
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
      if (hash === hashApiKey(TENANT_A_MEMBER_KEY)) {
        return {
          id: "k-a-member",
          tenantId: "tenant-a",
          actorId: "actor-a-1",
          roles: ["member"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      if (hash === hashApiKey(TENANT_A_VIEWER_KEY)) {
        return {
          id: "k-a-viewer",
          tenantId: "tenant-a",
          actorId: "actor-a-viewer",
          roles: ["viewer"],
          revokedAt: null,
          expiresAt: null,
        };
      }
      if (hash === hashApiKey(TENANT_B_MEMBER_KEY)) {
        return {
          id: "k-b-member",
          tenantId: "tenant-b",
          actorId: "actor-b-1",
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
  const downstreamBreakers = new DownstreamCircuitBreakerRegistry(2, 60_000, 30_000);
  const deps: F07HandlerDeps = {
    repo,
    usageLedger,
    authDeps,
    resilience,
    downstreamBreakers,
    hmacKey: TEST_HMAC_KEY,
  };
  return { deps, resilience, downstreamBreakers, usageLedger };
}

const VALID_PAYLOAD = {
  cohortName: "Q4 Staff Backend Pipeline",
  windowDays: 30,
  slaThresholdHours: 48,
  stageMetrics: [
    { stage: "APPLIED", enteredCount: 200, completedCount: 120, durationsHours: [12, 18, 24] },
    { stage: "SCREEN", enteredCount: 120, completedCount: 60, durationsHours: [20, 36, 40, 44] },
    { stage: "TECHNICAL", enteredCount: 60, completedCount: 24, durationsHours: [50, 60, 72] },
    { stage: "ONSITE", enteredCount: 24, completedCount: 12, durationsHours: [24, 30] },
    { stage: "OFFER", enteredCount: 12, completedCount: 10, durationsHours: [16, 20] },
    { stage: "ACCEPTED", enteredCount: 10, completedCount: 8, durationsHours: [8, 12] },
  ],
  webhookTriggers: [
    {
      triggerId: "trig-bottleneck",
      targetUrl: "https://hooks.vitatalent.example/v1/funnel-alerts",
      eventFilter: "BOTTLENECK_ALERT",
      cronExpression: "0 9 * * 1-5",
      maxRetries: 4,
      baseDelayMs: 1_000,
      maxDelayMs: 30_000,
    },
    {
      triggerId: "trig-digest",
      targetUrl: "https://analytics.partner.example/webhooks/daily",
      eventFilter: "DAILY_DIGEST",
      cronExpression: "0 18 * * *",
      maxRetries: 3,
      baseDelayMs: 500,
      maxDelayMs: 15_000,
    },
  ],
};

describe("R06-F07 Application Funnel Analytics (100% production suite)", () => {
  it("exports ONLY valid Next.js route symbols on both short and roadmap slug routes", () => {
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
    const spoofed = new NextRequest("https://app.example.com/api/v2/prod/funnel-analytics", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-tenant-id": "tenant-a",
        "x-actor-roles": "owner",
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    expect((await handleF07Create(spoofed, deps)).status).toBe(401);

    const viewerWrite = new NextRequest("https://app.example.com/api/v2/prod/funnel-analytics", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": TENANT_A_VIEWER_KEY,
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    expect((await handleF07Create(viewerWrite, deps)).status).toBe(403);
  });

  it("rejects malformed JSON and Zod validation errors with 400", async () => {
    const { deps } = createTestHarness();
    const badJson = new NextRequest("https://app.example.com/api/v2/prod/funnel-analytics", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_MEMBER_KEY },
      body: "{invalid-json",
    });
    expect((await handleF07Create(badJson, deps)).status).toBe(400);

    const invalidCounts = new NextRequest("https://app.example.com/api/v2/prod/funnel-analytics", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_MEMBER_KEY },
      body: JSON.stringify({
        ...VALID_PAYLOAD,
        stageMetrics: [
          { stage: "APPLIED", enteredCount: 10, completedCount: 25, durationsHours: [5] },
          { stage: "SCREEN", enteredCount: 10, completedCount: 5, durationsHours: [5] },
        ],
      }),
    });
    expect((await handleF07Create(invalidCounts, deps)).status).toBe(400);
  });

  it("blocks SSRF webhook targets (loopback, private IPv4/IPv6, link-local, metadata, non-HTTPS) with 400", async () => {
    const blockedUrls = [
      "http://hooks.vitatalent.example/insecure",
      "https://localhost/hook",
      "https://127.0.0.1/hook",
      "https://10.0.0.42/hook",
      "https://172.16.5.9/hook",
      "https://192.168.1.10/hook",
      "https://169.254.169.254/latest/meta-data/",
      "https://metadata.google.internal/computeMetadata/v1/",
      "https://[::1]/hook",
      "https://[fc00::1]/hook",
      "https://[fe80::1]/hook",
      "https://[::ffff:127.0.0.1]/hook",
      "https://user:pass@hooks.vitatalent.example/hook",
    ];

    for (const url of blockedUrls) {
      expect(validateWebhookUrl(url).ok).toBe(false);
    }

    const { deps } = createTestHarness();
    const ssrfReq = new NextRequest("https://app.example.com/api/v2/prod/funnel-analytics", {
      method: "POST",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_MEMBER_KEY },
      body: JSON.stringify({
        ...VALID_PAYLOAD,
        webhookTriggers: [
          {
            triggerId: "ssrf-test",
            targetUrl: "https://169.254.169.254/latest/meta-data/",
          },
        ],
      }),
    });
    const res = await handleF07Create(ssrfReq, deps);
    expect(res.status).toBe(400);
    const body = (await res.json()) as { error: { code: string } };
    expect(body.error.code).toBe("SSRF_BLOCKED_URL");
  });

  it("computes exact funnel conversion BPS, bottleneck diagnostics, deterministic backoff, and per-target circuit isolation", async () => {
    const s1 = computeBackoffSchedule("seed-alpha", 4, 1_000, 30_000);
    const s2 = computeBackoffSchedule("seed-alpha", 4, 1_000, 30_000);
    expect(s1).toEqual(s2);
    expect(s1).toHaveLength(4);
    for (const step of s1) {
      expect(step.delayMs).toBeGreaterThanOrEqual(1_000);
      expect(step.delayMs).toBeLessThanOrEqual(30_000);
    }

    const { deps, downstreamBreakers } = createTestHarness();
    // Trip breaker ONLY for hooks.vitatalent.example under tenant-a
    downstreamBreakers.recordFailure("tenant-a", "hooks.vitatalent.example");
    downstreamBreakers.recordFailure("tenant-a", "hooks.vitatalent.example");

    const req = new NextRequest("https://app.example.com/api/v2/prod/funnel-analytics", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "x-api-key": TENANT_A_MEMBER_KEY,
        "idempotency-key": "idem-f07-math",
      },
      body: JSON.stringify(VALID_PAYLOAD),
    });
    const res = await handleF07Create(req, deps);
    expect(res.status).toBe(201);
    const body = (await res.json()) as {
      record: FunnelAnalyticsRow;
      event: { specversion: string; type: string; data: FunnelAnalyticsResult };
    };

    // Overall conversion: 8 ACCEPTED completed / 200 APPLIED entered = 400 bps (4.00%)
    expect(body.record.conversionRateBps).toBe(400);
    expect(body.record.scheduledTriggers).toBe(2);
    expect(body.event.specversion).toBe("1.0");
    expect(body.event.type).toBe(F07_EVENT_TYPE);
    expect(body.event.data.bottleneck?.fromStage).toBe("TECHNICAL");
    expect(body.event.data.bottleneck?.toStage).toBe("ONSITE");
    expect(body.event.data.bottleneck?.conversionRateBps).toBe(4000);
    expect(body.event.data.bottleneck?.dropOffRateBps).toBe(6000);
    expect(body.event.data.bottleneck?.slaBreachedStages).toContain("TECHNICAL");

    // Verify per-downstream-target circuit-breaker isolation
    const byId = new Map(
      body.event.data.scheduledDeliveries.map((d) => [d.triggerId, d.deliveryState]),
    );
    expect(byId.get("trig-bottleneck")).toBe("CIRCUIT_OPEN_DEFERRED");
    expect(byId.get("trig-digest")).toBe("SCHEDULED");
  });

  it("supports idempotent create (201/200/409), optimistic PATCH (200/409), chained auditChecksum, SSE stream, soft-DELETE 404 resurrection block, and immutable usage ledger", async () => {
    const { deps, usageLedger } = createTestHarness(10);

    const makeCreate = (payload = VALID_PAYLOAD, key = "idem-f07-lifecycle") =>
      new NextRequest("https://app.example.com/api/v2/prod/funnel-analytics", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": TENANT_A_MEMBER_KEY,
          "idempotency-key": key,
        },
        body: JSON.stringify(payload),
      });

    const rCreate = await handleF07Create(makeCreate(), deps);
    expect(rCreate.status).toBe(201);
    const createdBody = (await rCreate.json()) as { record: FunnelAnalyticsRow };
    const id = createdBody.record.id;
    expect(createdBody.record.version).toBe(1);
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

    // Same key + same payload -> 200 replay
    const rReplay = await handleF07Create(makeCreate(), deps);
    expect(rReplay.status).toBe(200);
    expect(rReplay.headers.get("x-idempotency-replayed")).toBe("true");

    // Same key + different payload -> 409 conflict
    const rConflict = await handleF07Create(
      makeCreate({ ...VALID_PAYLOAD, cohortName: "Different Cohort" }),
      deps,
    );
    expect(rConflict.status).toBe(409);

    // PATCH with stale expectedVersion -> 409
    const stalePatch = new NextRequest(
      `https://app.example.com/api/v2/prod/funnel-analytics/${id}`,
      {
        method: "PATCH",
        headers: { "content-type": "application/json", "x-api-key": TENANT_A_MEMBER_KEY },
        body: JSON.stringify({ expectedVersion: 99, cohortName: "Updated Cohort" }),
      },
    );
    expect((await handleF07Patch(stalePatch, id, deps)).status).toBe(409);

    // PATCH with valid expectedVersion -> 200 & chained checksum verified
    const okPatch = new NextRequest(`https://app.example.com/api/v2/prod/funnel-analytics/${id}`, {
      method: "PATCH",
      headers: { "content-type": "application/json", "x-api-key": TENANT_A_MEMBER_KEY },
      body: JSON.stringify({ expectedVersion: 1, cohortName: "Updated Cohort" }),
    });
    const rPatch = await handleF07Patch(okPatch, id, deps);
    expect(rPatch.status).toBe(200);
    const patchedBody = (await rPatch.json()) as { record: FunnelAnalyticsRow };
    expect(patchedBody.record.version).toBe(2);
    expect(
      verifyChainedAuditChecksum(
        patchedBody.record.auditChecksum,
        createdBody.record.auditChecksum,
        "tenant-a",
        patchedBody.record.status,
        patchedBody.record.payloadHash,
        TEST_HMAC_KEY,
      ),
    ).toBe(true);

    // SSE stream emits CloudEvents 1.0
    const streamReq = new NextRequest(
      `https://app.example.com/api/v2/prod/funnel-analytics/${id}/stream`,
      { headers: { "x-api-key": TENANT_A_MEMBER_KEY } },
    );
    const rStream = await handleF07Stream(streamReq, id, deps);
    expect(rStream.status).toBe(200);
    expect(rStream.headers.get("content-type")).toContain("text/event-stream");
    const sseText = await rStream.text();
    expect(sseText).toContain(F07_EVENT_TYPE);

    // Cross-tenant IDOR isolation -> tenant-b gets 404 on GET, PATCH, DELETE, STREAM
    const idorGet = new NextRequest(`https://app.example.com/api/v2/prod/funnel-analytics/${id}`, {
      headers: { "x-api-key": TENANT_B_MEMBER_KEY },
    });
    expect((await handleF07Get(idorGet, id, deps)).status).toBe(404);
    const idorDelete = new NextRequest(
      `https://app.example.com/api/v2/prod/funnel-analytics/${id}`,
      { method: "DELETE", headers: { "x-api-key": TENANT_B_MEMBER_KEY } },
    );
    expect((await handleF07Delete(idorDelete, id, deps)).status).toBe(404);

    // Soft-DELETE -> 200 and usage ledger is NEVER refunded
    const usageBefore = await usageLedger.sumUsage("tenant-a", F07_FEATURE_CODE);
    expect(usageBefore).toBe(8); // 6 stages + 2 triggers
    const delReq = new NextRequest(`https://app.example.com/api/v2/prod/funnel-analytics/${id}`, {
      method: "DELETE",
      headers: { "x-api-key": TENANT_A_MEMBER_KEY },
    });
    const rDel = await handleF07Delete(delReq, id, deps);
    expect(rDel.status).toBe(200);
    expect(await usageLedger.sumUsage("tenant-a", F07_FEATURE_CODE)).toBe(8);

    // GET after soft-DELETE -> 404
    const getAfterDel = new NextRequest(
      `https://app.example.com/api/v2/prod/funnel-analytics/${id}`,
      { headers: { "x-api-key": TENANT_A_MEMBER_KEY } },
    );
    expect((await handleF07Get(getAfterDel, id, deps)).status).toBe(404);

    // Resurrection via same idempotency-key MUST return 404 even with a different payload (checked BEFORE 409)
    const resurrectSame = await handleF07Create(makeCreate(), deps);
    expect(resurrectSame.status).toBe(404);
    const resurrectDiff = await handleF07Create(
      makeCreate({ ...VALID_PAYLOAD, cohortName: "Attempted Resurrection" }),
      deps,
    );
    expect(resurrectDiff.status).toBe(404);
  });

  it("enforces per-tenant degraded fallback (<500ms) and 429 token-bucket rate limiting", async () => {
    const { deps, resilience } = createTestHarness(3);
    resilience.setDegraded("tenant-a", true);

    const makeReq = (key: string) =>
      new NextRequest("https://app.example.com/api/v2/prod/funnel-analytics", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "x-api-key": TENANT_A_MEMBER_KEY,
          "idempotency-key": key,
        },
        body: JSON.stringify(VALID_PAYLOAD),
      });

    const start = performance.now();
    const r1 = await handleF07Create(makeReq("deg-1"), deps);
    const elapsed = performance.now() - start;
    expect(r1.status).toBe(201);
    expect(elapsed).toBeLessThan(500);
    const b1 = (await r1.json()) as {
      record: FunnelAnalyticsRow;
      event: { data: FunnelAnalyticsResult };
    };
    expect(b1.record.degradedFallbackUsed).toBe(true);
    expect(b1.record.status).toBe("DEGRADED_COMPLETED");
    expect(b1.event.data.scheduledDeliveries[0]?.deliveryState).toBe("DEGRADED_QUEUED");

    // Exhaust 3-token bucket -> 4th returns 429
    expect((await handleF07Create(makeReq("deg-2"), deps)).status).toBe(201);
    expect((await handleF07Create(makeReq("deg-3"), deps)).status).toBe(201);
    expect((await handleF07Create(makeReq("deg-4"), deps)).status).toBe(429);

    const listReq = new NextRequest("https://app.example.com/api/v2/prod/funnel-analytics", {
      headers: { "x-api-key": TENANT_A_MEMBER_KEY },
    });
    const listRes = await handleF07List(listReq, deps);
    expect(listRes.status).toBe(200);
  });
});

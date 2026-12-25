import { describe, expect, it } from "vitest";

import { signProdBearerToken, type ProdAuthDeps, type ProdRole } from "@/lib/auth/prod-guard";
import { TenantResilienceController } from "@/lib/prod/batch01-kernel";
import type {
  CreateStateInput,
  FeatureStateRepository,
  ProdUsageLedgerRepository,
  UpdateStateInput,
} from "@/lib/prod/batch01-repositories";
import type { BillingEntitlementRow } from "@/lib/prod/batch04-repositories";

import {
  BILLING_PLANS,
  EntitlementCache,
  evaluateBillingMetering,
  F20_CONTRACT_ID,
  F20_EVENT_TYPE,
  F20_FEATURE_CODE,
  handleF20Create,
  handleF20Delete,
  handleF20Get,
  handleF20List,
  handleF20Patch,
  handleF20Stream,
  signStripeWebhookPayload,
  verifyStripeWebhookSignature,
} from "./f20-billing-metering";

const TEST_HMAC = new Uint8Array(32).fill(20);
const TEST_WEBHOOK_HMAC = new Uint8Array(32).fill(99);

function createHarness(rateLimitCapacity = 60, fixedNowSec?: number) {
  const rows = new Map<string, BillingEntitlementRow>();
  const usage: { tenantId: string; featureCode: string; unitsConsumed: number }[] = [];

  const repo: FeatureStateRepository<
    BillingEntitlementRow,
    { readonly planTier: string; readonly meteredUnits: number }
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
    async create(input: CreateStateInput & { planTier: string; meteredUnits: number }) {
      const now = new Date();
      const row: BillingEntitlementRow = {
        id: `f20-${rows.size + 1}`,
        tenantId: input.tenantId,
        actorId: input.actorId,
        idempotencyKey: input.idempotencyKey,
        payloadHash: input.payloadHash,
        status: input.status,
        version: 1,
        planTier: input.planTier,
        meteredUnits: input.meteredUnits,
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
      input: UpdateStateInput & { planTier?: string; meteredUnits?: number },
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
      const next: BillingEntitlementRow = {
        ...r,
        status: input.status,
        payloadHash: input.payloadHash,
        planTier: input.planTier ?? r.planTier,
        meteredUnits: input.meteredUnits ?? r.meteredUnits,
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
    authorization: `Bearer ${signProdBearerToken({ tenantId, actorId, roles, exp: Math.floor(Date.now() / 1000) + 300 }, TEST_HMAC)}`,
  });

  return {
    deps: {
      repo,
      usageLedger,
      authDeps,
      resilience: new TenantResilienceController(5, 30_000, 15_000, rateLimitCapacity, 0),
      hmacKey: TEST_HMAC,
      webhookHmacKey: TEST_WEBHOOK_HMAC,
      entitlementCache: new EntitlementCache(),
      ...(fixedNowSec !== undefined ? { nowSec: () => fixedNowSec } : {}),
    },
    usageLedger,
    makeAuth,
  };
}

describe("R06-F20 Stripe/Usage Metering & Self-Serve Billing (OWN-14)", () => {
  it("computes windowed usage aggregation, deduplication, overage math, and <10ms cached entitlements across all plans", () => {
    const cache = new EntitlementCache();

    // FREE plan hard-cap overage
    const freeRes = evaluateBillingMetering(
      "tenant-free",
      {
        planTier: "FREE",
        windowStartIso: "2026-01-01T00:00:00.000Z",
        windowEndIso: "2026-01-31T23:59:59.999Z",
        priorMeteredUnits: 80,
        usageEvents: [
          { eventId: "e1", metricName: "mock_interviews", units: 30 },
          { eventId: "e1", metricName: "mock_interviews", units: 30 }, // duplicate ignored
        ],
        requestedFeature: "core_metering",
        simulateDegraded: false,
      },
      { cache },
    );
    expect(freeRes.contractId).toBe(F20_CONTRACT_ID);
    expect(freeRes.uniqueEventCount).toBe(1);
    expect(freeRes.duplicateEventCount).toBe(1);
    expect(freeRes.totalMeteredUnits).toBe(110);
    expect(freeRes.overageUnits).toBe(10);
    expect(freeRes.entitlement.allowed).toBe(false);
    expect(freeRes.entitlement.reason).toBe("HARD_QUOTA_EXCEEDED");
    expect(freeRes.entitlement.evalLatencyMs).toBeLessThan(10);

    // PRO plan billable overage + cache hit verification
    const proInput = {
      planTier: "PRO" as const,
      windowStartIso: "2026-01-01T00:00:00.000Z",
      windowEndIso: "2026-01-31T23:59:59.999Z",
      priorMeteredUnits: 2_400,
      usageEvents: [
        { eventId: "p1", metricName: "ai_tokens", units: 150 },
        { eventId: "p2", metricName: "resume_tailor", units: 50 },
      ],
      requestedFeature: "stripe_webhooks",
      simulateDegraded: false,
    };
    const proFirst = evaluateBillingMetering("tenant-pro", proInput, { cache });
    expect(proFirst.totalMeteredUnits).toBe(2_600);
    expect(proFirst.overageUnits).toBe(100);
    expect(proFirst.overageCostCents).toBe(100 * BILLING_PLANS.PRO.overageUnitCents);
    expect(proFirst.estimatedTotalCostCents).toBe(
      BILLING_PLANS.PRO.monthlyBaseCents + 100 * BILLING_PLANS.PRO.overageUnitCents,
    );
    expect(proFirst.entitlement.allowed).toBe(true);
    expect(proFirst.entitlement.reason).toBe("OVERAGE_BILLABLE");
    expect(proFirst.entitlement.cacheHit).toBe(false);
    expect(proFirst.entitlement.evalLatencyMs).toBeLessThan(10);

    const proCached = evaluateBillingMetering("tenant-pro", proInput, { cache });
    expect(proCached.entitlement.cacheHit).toBe(true);
    expect(proCached.entitlement.evalLatencyMs).toBeLessThan(10);

    // COACH and INSTITUTIONAL plans within quota
    const coachRes = evaluateBillingMetering(
      "tenant-coach",
      {
        planTier: "COACH",
        windowStartIso: "2026-01-01T00:00:00.000Z",
        windowEndIso: "2026-01-31T23:59:59.999Z",
        priorMeteredUnits: 1_000,
        usageEvents: [{ eventId: "c1", metricName: "cohort_sessions", units: 500 }],
        requestedFeature: "cohort_billing",
        simulateDegraded: false,
      },
      { cache },
    );
    expect(coachRes.remainingIncludedUnits).toBe(8_500);
    expect(coachRes.entitlement.allowed).toBe(true);
    expect(coachRes.entitlement.reason).toBe("ENTITLED");

    const instRes = evaluateBillingMetering(
      "tenant-inst",
      {
        planTier: "INSTITUTIONAL",
        windowStartIso: "2026-01-01T00:00:00.000Z",
        windowEndIso: "2026-01-31T23:59:59.999Z",
        priorMeteredUnits: 25_000,
        usageEvents: [{ eventId: "i1", metricName: "otel_spans", units: 5_000 }],
        requestedFeature: "otel_export",
        simulateDegraded: false,
      },
      { cache },
    );
    expect(instRes.remainingIncludedUnits).toBe(70_000);
    expect(instRes.entitlement.allowed).toBe(true);
    expect(instRes.entitlement.reason).toBe("ENTITLED");
  });

  it("verifies HKDF-isolated HMAC-SHA256 Stripe webhooks and rejects tampered or replayed signatures", () => {
    const nowSec = 1_760_000_000;
    const rawPayload = JSON.stringify({ id: "evt_123", type: "invoice.paid", amount_paid: 2900 });
    const sigHeader = signStripeWebhookPayload(rawPayload, nowSec, TEST_WEBHOOK_HMAC);

    const ok = verifyStripeWebhookSignature(rawPayload, sigHeader, {
      secretKey: TEST_WEBHOOK_HMAC,
      toleranceSec: 300,
      nowSec: nowSec + 120,
    });
    expect(ok.valid).toBe(true);
    expect(ok.reason).toBe("VERIFIED");

    const tampered = verifyStripeWebhookSignature(`${rawPayload} `, sigHeader, {
      secretKey: TEST_WEBHOOK_HMAC,
      toleranceSec: 300,
      nowSec: nowSec + 10,
    });
    expect(tampered.valid).toBe(false);
    expect(tampered.reason).toBe("INVALID_SIGNATURE");

    const replayed = verifyStripeWebhookSignature(rawPayload, sigHeader, {
      secretKey: TEST_WEBHOOK_HMAC,
      toleranceSec: 300,
      nowSec: nowSec + 301,
    });
    expect(replayed.valid).toBe(false);
    expect(replayed.reason).toBe("REPLAY_WINDOW_EXCEEDED");

    const malformed = verifyStripeWebhookSignature(rawPayload, "invalid-header", {
      secretKey: TEST_WEBHOOK_HMAC,
      nowSec,
    });
    expect(malformed.valid).toBe(false);
    expect(malformed.reason).toBe("MALFORMED_HEADER");
  });

  it("enforces fail-closed auth (401/403), rejects spoofed headers, and validates Zod payloads (400)", async () => {
    const { deps, makeAuth } = createHarness();

    const unauth = await handleF20List(
      new Request("https://app.test/api/v2/prod/billing-metering", {
        headers: { "x-tenant-id": "spoof", "x-actor-roles": "owner" },
      }),
      deps,
    );
    expect(unauth.status).toBe(401);

    const viewerWrite = await handleF20Create(
      new Request("https://app.test/api/v2/prod/billing-metering", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["viewer"]) },
        body: JSON.stringify({
          planTier: "PRO",
          usageEvents: [{ eventId: "e1", metricName: "tokens", units: 10 }],
        }),
      }),
      deps,
    );
    expect(viewerWrite.status).toBe(403);

    const badZod = await handleF20Create(
      new Request("https://app.test/api/v2/prod/billing-metering", {
        method: "POST",
        headers: { "content-type": "application/json", ...makeAuth("t1", "u1", ["member"]) },
        body: JSON.stringify({
          planTier: "ENTERPRISE_INVALID",
          usageEvents: [],
        }),
      }),
      deps,
    );
    expect(badZod.status).toBe(400);
  });

  it("rejects invalid or replayed Stripe webhook signatures on POST with 401", async () => {
    const nowSec = 1_760_000_500;
    const { deps, makeAuth } = createHarness(60, nowSec);
    const auth = makeAuth("tenant-wh", "actor-wh", ["admin"]);
    const webhookBody = JSON.stringify({ id: "evt_wh_1", amount: 9900 });
    const oldSig = signStripeWebhookPayload(webhookBody, nowSec - 600, TEST_WEBHOOK_HMAC);

    const replayRes = await handleF20Create(
      new Request("https://app.test/api/v2/prod/billing-metering", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({
          planTier: "COACH",
          usageEvents: [{ eventId: "wh-1", metricName: "sessions", units: 5 }],
          stripeWebhook: {
            eventId: "evt_wh_1",
            eventType: "invoice.paid",
            payload: webhookBody,
            signatureHeader: oldSig,
            toleranceSec: 300,
          },
        }),
      }),
      deps,
    );
    expect(replayRes.status).toBe(401);

    const badSigRes = await handleF20Create(
      new Request("https://app.test/api/v2/prod/billing-metering", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({
          planTier: "COACH",
          usageEvents: [{ eventId: "wh-2", metricName: "sessions", units: 5 }],
          stripeWebhook: {
            eventId: "evt_wh_2",
            eventType: "invoice.paid",
            payload: webhookBody,
            signatureHeader: `t=${nowSec},v1=${"a".repeat(64)}`,
            toleranceSec: 300,
          },
        }),
      }),
      deps,
    );
    expect(badSigRes.status).toBe(401);
  });

  it("handles full CRUD, idempotency 201/200/409, optimistic lock 200/409, soft delete 404 resurrection block, immutable ledger, IDOR 404, CloudEvents 1.0, and SSE", async () => {
    const nowSec = 1_760_001_000;
    const { deps, usageLedger, makeAuth } = createHarness(60, nowSec);
    const authA = makeAuth("tenant-a", "actor-a", ["member"]);
    const authB = makeAuth("tenant-b", "actor-b", ["member"]);

    const webhookPayload = JSON.stringify({ id: "evt_sync_1", status: "paid" });
    const webhookSig = signStripeWebhookPayload(webhookPayload, nowSec, TEST_WEBHOOK_HMAC);

    const payload = {
      planTier: "PRO",
      priorMeteredUnits: 2_000,
      usageEvents: [
        { eventId: "u1", metricName: "ai_tokens", units: 300 },
        { eventId: "u2", metricName: "resume_tailor", units: 100 },
      ],
      stripeWebhook: {
        eventId: "evt_sync_1",
        eventType: "invoice.paid",
        payload: webhookPayload,
        signatureHeader: webhookSig,
        toleranceSec: 300,
      },
    };

    const c1 = await handleF20Create(
      new Request("https://app.test/api/v2/prod/billing-metering", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f20-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(c1.status).toBe(201);
    const created = (await c1.json()) as {
      id: string;
      status: string;
      meteredUnits: number;
      auditChecksum: string;
      event: { specversion: string; type: string };
    };
    expect(created.status).toBe("BILLING_SYNCED");
    expect(created.meteredUnits).toBe(2_400);
    expect(created.event.specversion).toBe("1.0");
    expect(created.event.type).toBe(F20_EVENT_TYPE);

    const replay = await handleF20Create(
      new Request("https://app.test/api/v2/prod/billing-metering", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f20-1", ...authA },
        body: JSON.stringify(payload),
      }),
      deps,
    );
    expect(replay.status).toBe(200);

    const conflict = await handleF20Create(
      new Request("https://app.test/api/v2/prod/billing-metering", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f20-1", ...authA },
        body: JSON.stringify({ ...payload, planTier: "COACH" }),
      }),
      deps,
    );
    expect(conflict.status).toBe(409);

    const idor = await handleF20Get(
      new Request(`https://app.test/api/v2/prod/billing-metering/${created.id}`, { headers: authB }),
      created.id,
      deps,
    );
    expect(idor.status).toBe(404);

    const pOk = await handleF20Patch(
      new Request(`https://app.test/api/v2/prod/billing-metering/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, planTier: "COACH", additionalUnits: 250 }),
      }),
      created.id,
      deps,
    );
    expect(pOk.status).toBe(200);
    const patched = (await pOk.json()) as {
      version: number;
      planTier: string;
      meteredUnits: number;
      auditChecksum: string;
    };
    expect(patched.version).toBe(2);
    expect(patched.planTier).toBe("COACH");
    expect(patched.meteredUnits).toBe(2_650);
    expect(patched.auditChecksum).not.toBe(created.auditChecksum);

    const pStale = await handleF20Patch(
      new Request(`https://app.test/api/v2/prod/billing-metering/${created.id}`, {
        method: "PATCH",
        headers: { "content-type": "application/json", ...authA },
        body: JSON.stringify({ expectedVersion: 1, planTier: "INSTITUTIONAL" }),
      }),
      created.id,
      deps,
    );
    expect(pStale.status).toBe(409);

    const sse = await handleF20Stream(
      new Request(`https://app.test/api/v2/prod/billing-metering/${created.id}/stream`, {
        headers: authA,
      }),
      created.id,
      deps,
    );
    expect(sse.status).toBe(200);
    const sseText = await sse.text();
    expect(sseText).toContain(F20_EVENT_TYPE);
    expect(sseText).toContain(F20_CONTRACT_ID);

    const del = await handleF20Delete(
      new Request(`https://app.test/api/v2/prod/billing-metering/${created.id}`, {
        method: "DELETE",
        headers: authA,
      }),
      created.id,
      deps,
    );
    expect(del.status).toBe(200);
    const delBody = (await del.json()) as { deleted: boolean; usageRefunded: boolean };
    expect(delBody.deleted).toBe(true);
    expect(delBody.usageRefunded).toBe(false);
    expect(await usageLedger.sumUsage("tenant-a", F20_FEATURE_CODE)).toBe(400);

    // Soft-deleted record must return 404 BEFORE 409 even on different payload
    const resurrect = await handleF20Create(
      new Request("https://app.test/api/v2/prod/billing-metering", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": "idem-f20-1", ...authA },
        body: JSON.stringify({ ...payload, planTier: "INSTITUTIONAL" }),
      }),
      deps,
    );
    expect(resurrect.status).toBe(404);
  });

  it("enforces per-tenant 429 rate limits and < 500ms degraded fallback", async () => {
    const { deps, makeAuth } = createHarness(1);
    const auth = makeAuth("tenant-rl", "actor-rl", ["member"]);

    const ok = await handleF20Create(
      new Request("https://app.test/api/v2/prod/billing-metering", {
        method: "POST",
        headers: { "content-type": "application/json", ...auth },
        body: JSON.stringify({
          planTier: "PRO",
          simulateDegraded: true,
          usageEvents: [{ eventId: "deg-1", metricName: "ai_tokens", units: 25 }],
        }),
      }),
      deps,
    );
    expect(ok.status).toBe(201);
    const body = (await ok.json()) as { degradedFallbackUsed: boolean; latencyMs: number };
    expect(body.degradedFallbackUsed).toBe(true);
    expect(body.latencyMs).toBeLessThan(500);

    const limited = await handleF20List(
      new Request("https://app.test/api/v2/prod/billing-metering", { headers: auth }),
      deps,
    );
    expect(limited.status).toBe(429);
  });
});

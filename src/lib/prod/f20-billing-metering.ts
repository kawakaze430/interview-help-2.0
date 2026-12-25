import "server-only";

import { createHmac, randomUUID, timingSafeEqual } from "node:crypto";

import type { Prisma } from "@/generated/prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  authenticateAndAuthorize,
  type ProdAuthDeps,
  type ProdRole,
} from "@/lib/auth/prod-guard";
import { deriveKey } from "@/lib/keys";
import {
  buildCloudEvent,
  computeChainedAuditChecksum,
  computePayloadHash,
  createSseResponse,
  jsonNoStore,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type BillingEntitlementRow,
  PrismaBillingEntitlementRepository,
} from "@/lib/prod/batch04-repositories";

export const F20_FEATURE_CODE = "R06-F20";
export const F20_EVENT_TYPE = "com.vitatalent.r06.stripe_usage_metering_self_serve_billing.v1";
export const F20_EVENT_SOURCE = "/api/v2/prod/billing-metering";
export const F20_CONTRACT_ID = "contracts.telemetry.otel.v1";
const F20_GENESIS_CHECKSUM = "0".repeat(64);
const DEFAULT_WEBHOOK_TOLERANCE_SEC = 300;
const ENTITLEMENT_CACHE_TTL_MS = 30_000;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const BillingPlanTierSchema = z.enum(["FREE", "PRO", "COACH", "INSTITUTIONAL"]);
export type BillingPlanTier = z.infer<typeof BillingPlanTierSchema>;

export interface BillingPlanConfig {
  readonly tier: BillingPlanTier;
  readonly includedUnits: number;
  readonly monthlyBaseCents: number;
  readonly overageUnitCents: number;
  readonly hardQuotaCap: boolean;
  readonly maxConcurrentSeats: number;
  readonly features: readonly string[];
}

export const BILLING_PLANS: Readonly<Record<BillingPlanTier, BillingPlanConfig>> = {
  FREE: {
    tier: "FREE",
    includedUnits: 100,
    monthlyBaseCents: 0,
    overageUnitCents: 0,
    hardQuotaCap: true,
    maxConcurrentSeats: 1,
    features: ["core_metering", "self_serve_portal"],
  },
  PRO: {
    tier: "PRO",
    includedUnits: 2_500,
    monthlyBaseCents: 2_900,
    overageUnitCents: 2,
    hardQuotaCap: false,
    maxConcurrentSeats: 5,
    features: ["core_metering", "self_serve_portal", "priority_eval", "stripe_webhooks"],
  },
  COACH: {
    tier: "COACH",
    includedUnits: 10_000,
    monthlyBaseCents: 9_900,
    overageUnitCents: 1,
    hardQuotaCap: false,
    maxConcurrentSeats: 25,
    features: [
      "core_metering",
      "self_serve_portal",
      "priority_eval",
      "stripe_webhooks",
      "cohort_billing",
    ],
  },
  INSTITUTIONAL: {
    tier: "INSTITUTIONAL",
    includedUnits: 100_000,
    monthlyBaseCents: 49_900,
    overageUnitCents: 1,
    hardQuotaCap: false,
    maxConcurrentSeats: 250,
    features: [
      "core_metering",
      "self_serve_portal",
      "priority_eval",
      "stripe_webhooks",
      "cohort_billing",
      "custom_sla",
      "otel_export",
    ],
  },
};

const UsageEventSchema = z.object({
  eventId: z.string().trim().min(1).max(128),
  metricName: z.string().trim().min(1).max(120),
  units: z.number().int().min(0).max(1_000_000),
  timestampSec: z.number().int().min(0).optional(),
});

const StripeWebhookEnvelopeSchema = z.object({
  eventId: z.string().trim().min(1).max(128),
  eventType: z.enum([
    "invoice.paid",
    "invoice.payment_failed",
    "customer.subscription.updated",
    "customer.subscription.deleted",
    "checkout.session.completed",
  ]),
  payload: z.string().min(2).max(16_384),
  signatureHeader: z.string().trim().min(1).max(512),
  toleranceSec: z.number().int().min(1).max(3_600).default(DEFAULT_WEBHOOK_TOLERANCE_SEC),
});

export const CreateBillingMeteringSchema = z.object({
  planTier: BillingPlanTierSchema,
  windowStartIso: z.string().trim().min(1).max(64).default("2026-01-01T00:00:00.000Z"),
  windowEndIso: z.string().trim().min(1).max(64).default("2026-01-31T23:59:59.999Z"),
  priorMeteredUnits: z.number().int().min(0).max(10_000_000).default(0),
  usageEvents: z.array(UsageEventSchema).min(1).max(500),
  stripeWebhook: StripeWebhookEnvelopeSchema.optional(),
  requestedFeature: z.string().trim().min(1).max(80).default("core_metering"),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchBillingMeteringSchema = z.object({
  expectedVersion: z.number().int().min(1),
  planTier: BillingPlanTierSchema.optional(),
  additionalUnits: z.number().int().min(0).max(1_000_000).optional(),
  requestedFeature: z.string().trim().min(1).max(80).optional(),
  status: z.enum(["COMPLETED", "DEGRADED_COMPLETED", "OVER_QUOTA", "BILLING_SYNCED"]).optional(),
});

export type CreateBillingMeteringInput = z.infer<typeof CreateBillingMeteringSchema>;

export interface StripeWebhookVerificationResult {
  readonly valid: boolean;
  readonly reason: "VERIFIED" | "MALFORMED_HEADER" | "REPLAY_WINDOW_EXCEEDED" | "INVALID_SIGNATURE";
  readonly timestampSec: number | null;
  readonly ageSeconds: number | null;
}

export interface EntitlementEvaluation {
  readonly planTier: BillingPlanTier;
  readonly requestedFeature: string;
  readonly allowed: boolean;
  readonly reason: "ENTITLED" | "OVERAGE_BILLABLE" | "HARD_QUOTA_EXCEEDED" | "FEATURE_NOT_IN_PLAN";
  readonly remainingIncludedUnits: number;
  readonly overageUnits: number;
  readonly cacheHit: boolean;
  readonly evalLatencyMs: number;
}

export interface BillingMeteringResult {
  readonly contractId: string;
  readonly planTier: BillingPlanTier;
  readonly windowStartIso: string;
  readonly windowEndIso: string;
  readonly uniqueEventCount: number;
  readonly duplicateEventCount: number;
  readonly windowUnits: number;
  readonly totalMeteredUnits: number;
  readonly unitsByMetric: Readonly<Record<string, number>>;
  readonly includedUnits: number;
  readonly remainingIncludedUnits: number;
  readonly overageUnits: number;
  readonly monthlyBaseCents: number;
  readonly overageCostCents: number;
  readonly estimatedTotalCostCents: number;
  readonly entitlement: EntitlementEvaluation;
  readonly webhookVerification: StripeWebhookVerificationResult | null;
  readonly degradedFallbackUsed: boolean;
}

export interface F20HandlerDeps {
  readonly repo?: FeatureStateRepository<
    BillingEntitlementRow,
    { readonly planTier: string; readonly meteredUnits: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
  readonly webhookHmacKey?: Uint8Array;
  readonly entitlementCache?: EntitlementCache;
  readonly nowSec?: () => number;
}

interface CachedEntitlementEntry {
  readonly allowed: boolean;
  readonly reason: EntitlementEvaluation["reason"];
  readonly remainingIncludedUnits: number;
  readonly overageUnits: number;
  readonly expiresAtMs: number;
}

/**
 * Deterministic < 10ms per-tenant entitlement cache with TTL eviction.
 */
export class EntitlementCache {
  private readonly store = new Map<string, CachedEntitlementEntry>();

  constructor(private readonly ttlMs = ENTITLEMENT_CACHE_TTL_MS) {}

  evaluate(
    tenantId: string,
    planTier: BillingPlanTier,
    totalMeteredUnits: number,
    requestedFeature: string,
    nowMs = Date.now(),
  ): EntitlementEvaluation {
    const startMs = performance.now();
    const cacheKey = `${tenantId}:${planTier}:${totalMeteredUnits}:${requestedFeature}`;
    const cached = this.store.get(cacheKey);
    if (cached && nowMs < cached.expiresAtMs) {
      return {
        planTier,
        requestedFeature,
        allowed: cached.allowed,
        reason: cached.reason,
        remainingIncludedUnits: cached.remainingIncludedUnits,
        overageUnits: cached.overageUnits,
        cacheHit: true,
        evalLatencyMs: Number((performance.now() - startMs).toFixed(3)),
      };
    }

    const plan = BILLING_PLANS[planTier];
    const remainingIncludedUnits = Math.max(0, plan.includedUnits - totalMeteredUnits);
    const overageUnits = Math.max(0, totalMeteredUnits - plan.includedUnits);

    let allowed = true;
    let reason: EntitlementEvaluation["reason"] = "ENTITLED";

    if (!plan.features.includes(requestedFeature)) {
      allowed = false;
      reason = "FEATURE_NOT_IN_PLAN";
    } else if (overageUnits > 0 && plan.hardQuotaCap) {
      allowed = false;
      reason = "HARD_QUOTA_EXCEEDED";
    } else if (overageUnits > 0) {
      allowed = true;
      reason = "OVERAGE_BILLABLE";
    }

    this.store.set(cacheKey, {
      allowed,
      reason,
      remainingIncludedUnits,
      overageUnits,
      expiresAtMs: nowMs + this.ttlMs,
    });

    return {
      planTier,
      requestedFeature,
      allowed,
      reason,
      remainingIncludedUnits,
      overageUnits,
      cacheHit: false,
      evalLatencyMs: Number((performance.now() - startMs).toFixed(3)),
    };
  }

  clear(): void {
    this.store.clear();
  }
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);
const defaultEntitlementCache = new EntitlementCache();

function safeEqualHex(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) return false;
  return timingSafeEqual(bufA, bufB);
}

/**
 * Generates an HKDF-isolated HMAC-SHA256 Stripe-style signature header (`t=<sec>,v1=<hex>`).
 */
export function signStripeWebhookPayload(
  payload: string,
  timestampSec: number,
  secretKey: Uint8Array = deriveKey("prod-stripe-webhook-hmac"),
): string {
  const signedContent = `${timestampSec}.${payload}`;
  const digest = createHmac("sha256", secretKey).update(signedContent, "utf8").digest("hex");
  return `t=${timestampSec},v1=${digest}`;
}

/**
 * Verifies a Stripe-style HMAC-SHA256 webhook signature header with constant-time
 * `timingSafeEqual` and bounded replay-window enforcement.
 */
export function verifyStripeWebhookSignature(
  payload: string,
  signatureHeader: string,
  options?: {
    readonly secretKey?: Uint8Array;
    readonly toleranceSec?: number;
    readonly nowSec?: number;
  },
): StripeWebhookVerificationResult {
  const parts = signatureHeader
    .split(",")
    .map((segment) => segment.trim())
    .filter((segment) => segment.length > 0);

  let timestampRaw: string | null = null;
  const v1Signatures: string[] = [];

  for (const part of parts) {
    const eqIndex = part.indexOf("=");
    if (eqIndex <= 0) continue;
    const key = part.slice(0, eqIndex).trim();
    const value = part.slice(eqIndex + 1).trim();
    if (key === "t" && value.length > 0) {
      timestampRaw = value;
    } else if (key === "v1" && value.length > 0) {
      v1Signatures.push(value);
    }
  }

  if (!timestampRaw || !/^\d+$/.test(timestampRaw) || v1Signatures.length === 0) {
    return {
      valid: false,
      reason: "MALFORMED_HEADER",
      timestampSec: null,
      ageSeconds: null,
    };
  }

  const timestampSec = Number.parseInt(timestampRaw, 10);
  if (!Number.isSafeInteger(timestampSec) || timestampSec < 0) {
    return {
      valid: false,
      reason: "MALFORMED_HEADER",
      timestampSec: null,
      ageSeconds: null,
    };
  }

  const nowSec = options?.nowSec ?? Math.floor(Date.now() / 1000);
  const toleranceSec = options?.toleranceSec ?? DEFAULT_WEBHOOK_TOLERANCE_SEC;
  const ageSeconds = Math.abs(nowSec - timestampSec);

  if (ageSeconds > toleranceSec) {
    return {
      valid: false,
      reason: "REPLAY_WINDOW_EXCEEDED",
      timestampSec,
      ageSeconds,
    };
  }

  const key = options?.secretKey ?? deriveKey("prod-stripe-webhook-hmac");
  const expectedDigest = createHmac("sha256", key)
    .update(`${timestampSec}.${payload}`, "utf8")
    .digest("hex");

  const matched = v1Signatures.some((candidate) => safeEqualHex(candidate, expectedDigest));
  if (!matched) {
    return {
      valid: false,
      reason: "INVALID_SIGNATURE",
      timestampSec,
      ageSeconds,
    };
  }

  return {
    valid: true,
    reason: "VERIFIED",
    timestampSec,
    ageSeconds,
  };
}

/**
 * Core deterministic Stripe/Usage Metering & Self-Serve Billing engine:
 * - Deduplicates windowed usage events by `eventId`.
 * - Computes plan-tier quota utilization, overage units, and cent-exact billing totals.
 * - Runs < 10ms cached entitlement evaluation.
 */
export function evaluateBillingMetering(
  tenantId: string,
  input: CreateBillingMeteringInput,
  options?: {
    readonly degraded?: boolean;
    readonly webhookVerification?: StripeWebhookVerificationResult | null;
    readonly cache?: EntitlementCache;
  },
): BillingMeteringResult {
  const degraded = options?.degraded ?? false;
  const cache = options?.cache ?? defaultEntitlementCache;
  const seenIds = new Set<string>();
  const unitsByMetric: Record<string, number> = {};

  let uniqueEventCount = 0;
  let duplicateEventCount = 0;
  let windowUnits = 0;

  for (const evt of input.usageEvents) {
    if (seenIds.has(evt.eventId)) {
      duplicateEventCount += 1;
      continue;
    }
    seenIds.add(evt.eventId);
    uniqueEventCount += 1;
    windowUnits += evt.units;
    unitsByMetric[evt.metricName] = (unitsByMetric[evt.metricName] ?? 0) + evt.units;
  }

  const totalMeteredUnits = input.priorMeteredUnits + windowUnits;
  const plan = BILLING_PLANS[input.planTier];
  const remainingIncludedUnits = Math.max(0, plan.includedUnits - totalMeteredUnits);
  const overageUnits = Math.max(0, totalMeteredUnits - plan.includedUnits);
  const overageCostCents = overageUnits * plan.overageUnitCents;
  const estimatedTotalCostCents = plan.monthlyBaseCents + overageCostCents;

  const entitlement = cache.evaluate(
    tenantId,
    input.planTier,
    totalMeteredUnits,
    input.requestedFeature,
  );

  return {
    contractId: F20_CONTRACT_ID,
    planTier: input.planTier,
    windowStartIso: input.windowStartIso,
    windowEndIso: input.windowEndIso,
    uniqueEventCount,
    duplicateEventCount,
    windowUnits,
    totalMeteredUnits,
    unitsByMetric,
    includedUnits: plan.includedUnits,
    remainingIncludedUnits,
    overageUnits,
    monthlyBaseCents: plan.monthlyBaseCents,
    overageCostCents,
    estimatedTotalCostCents,
    entitlement,
    webhookVerification: options?.webhookVerification ?? null,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F20HandlerDeps) {
  return deps?.repo ?? new PrismaBillingEntitlementRepository();
}

function getLedger(deps?: F20HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F20HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function getCache(deps?: F20HandlerDeps) {
  return deps?.entitlementCache ?? defaultEntitlementCache;
}

function serializeRow(row: BillingEntitlementRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    planTier: row.planTier,
    meteredUnits: row.meteredUnits,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF20List(
  request: Request,
  deps?: F20HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore(
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } },
      429,
    );
  }

  const rows = await getRepo(deps).list(auth.principal.tenantId, 50);
  const usageUnitsTotal = await getLedger(deps).sumUsage(auth.principal.tenantId, F20_FEATURE_CODE);
  return jsonNoStore(
    {
      items: rows.map(serializeRow),
      count: rows.length,
      contractId: F20_CONTRACT_ID,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF20Create(
  request: Request,
  deps?: F20HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore(
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = CreateBillingMeteringSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid billing metering payload.",
          issues: parsed.error.issues,
        },
      },
      400,
    );
  }

  const input = parsed.data;
  if (input.targetTenantId && input.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore(
      { error: { code: "TENANT_MISMATCH", message: "Cross-tenant write forbidden." } },
      403,
    );
  }

  let webhookVerification: StripeWebhookVerificationResult | null = null;
  if (input.stripeWebhook) {
    webhookVerification = verifyStripeWebhookSignature(
      input.stripeWebhook.payload,
      input.stripeWebhook.signatureHeader,
      {
        secretKey: deps?.webhookHmacKey,
        toleranceSec: input.stripeWebhook.toleranceSec,
        nowSec: deps?.nowSec ? deps.nowSec() : undefined,
      },
    );
    if (!webhookVerification.valid) {
      return jsonNoStore(
        {
          error: {
            code:
              webhookVerification.reason === "REPLAY_WINDOW_EXCEEDED"
                ? "WEBHOOK_REPLAY_REJECTED"
                : "WEBHOOK_SIGNATURE_INVALID",
            message: `Stripe webhook verification failed: ${webhookVerification.reason}.`,
          },
        },
        401,
      );
    }
  }

  const idempotencyKey = request.headers.get("idempotency-key")?.trim() || randomUUID();
  const payloadHash = computePayloadHash(input);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "NOT_FOUND",
            message: "Deleted resource cannot be resurrected via idempotency replay.",
          },
        },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        {
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency-Key reused with different payload.",
          },
        },
        409,
      );
    }
    const event = buildCloudEvent(
      F20_EVENT_TYPE,
      F20_EVENT_SOURCE,
      existing.id,
      serializeRow(existing),
    );
    return jsonNoStore(
      {
        ...serializeRow(existing),
        idempotentReplay: true,
        event,
        latencyMs: Number((performance.now() - startMs).toFixed(2)),
      },
      200,
    );
  }

  const degraded = input.simulateDegraded || resilience.isDegraded(auth.principal.tenantId);
  const result = evaluateBillingMetering(auth.principal.tenantId, input, {
    degraded,
    webhookVerification,
    cache: getCache(deps),
  });

  const status = degraded
    ? "DEGRADED_COMPLETED"
    : !result.entitlement.allowed
      ? "OVER_QUOTA"
      : webhookVerification?.valid
        ? "BILLING_SYNCED"
        : "COMPLETED";

  const auditChecksum = computeChainedAuditChecksum(
    F20_GENESIS_CHECKSUM,
    auth.principal.tenantId,
    status,
    payloadHash,
    deps?.hmacKey,
  );

  const created = await repo.create({
    tenantId: auth.principal.tenantId,
    actorId: auth.principal.actorId,
    idempotencyKey,
    payloadHash,
    status,
    planTier: input.planTier,
    meteredUnits: result.totalMeteredUnits,
    payloadJson: input as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F20_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, result.windowUnits),
  });

  const event = buildCloudEvent(
    F20_EVENT_TYPE,
    F20_EVENT_SOURCE,
    created.id,
    serializeRow(created),
  );
  return jsonNoStore(
    {
      ...serializeRow(created),
      idempotentReplay: false,
      event,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    201,
  );
}

export async function handleF20Get(
  request: Request,
  id: string,
  deps?: F20HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Billing entitlement record not found." } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF20Patch(
  request: Request,
  id: string,
  deps?: F20HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = PatchBillingMeteringSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid PATCH payload.",
          issues: parsed.error.issues,
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Billing entitlement record not found." } },
      404,
    );
  }

  const prev = (existing.payloadJson ?? {}) as Partial<CreateBillingMeteringInput>;
  const existingPlanTier = BillingPlanTierSchema.safeParse(existing.planTier).success
    ? (existing.planTier as BillingPlanTier)
    : "FREE";
  const nextPlanTier: BillingPlanTier = parsed.data.planTier ?? prev.planTier ?? existingPlanTier;
  const nextUsageEvents = [...(prev.usageEvents ?? [{ eventId: "evt-base", metricName: "core", units: 0 }])];

  if (parsed.data.additionalUnits !== undefined && parsed.data.additionalUnits > 0) {
    nextUsageEvents.push({
      eventId: `evt-patch-v${existing.version + 1}`,
      metricName: "metered_adjustment",
      units: parsed.data.additionalUnits,
    });
  }

  const mergedInput: CreateBillingMeteringInput = {
    planTier: nextPlanTier,
    windowStartIso: prev.windowStartIso ?? "2026-01-01T00:00:00.000Z",
    windowEndIso: prev.windowEndIso ?? "2026-01-31T23:59:59.999Z",
    priorMeteredUnits: prev.priorMeteredUnits ?? 0,
    usageEvents: nextUsageEvents,
    requestedFeature: parsed.data.requestedFeature ?? prev.requestedFeature ?? "core_metering",
    simulateDegraded: prev.simulateDegraded ?? false,
  };

  const result = evaluateBillingMetering(auth.principal.tenantId, mergedInput, {
    degraded: existing.degradedFallbackUsed,
    webhookVerification: null,
    cache: getCache(deps),
  });

  const nextStatus =
    parsed.data.status ?? (!result.entitlement.allowed ? "OVER_QUOTA" : existing.status);
  const payloadHash = computePayloadHash(mergedInput);
  const auditChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    payloadHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    tenantId: auth.principal.tenantId,
    id,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash,
    planTier: nextPlanTier,
    meteredUnits: result.totalMeteredUnits,
    payloadJson: mergedInput as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Optimistic lock expectedVersion mismatch." } },
      409,
    );
  }

  const event = buildCloudEvent(
    F20_EVENT_TYPE,
    F20_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF20Delete(
  request: Request,
  id: string,
  deps?: F20HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Billing entitlement record not found." } },
      404,
    );
  }

  return jsonNoStore(
    {
      id,
      deleted: true,
      usageRefunded: false,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF20Stream(
  request: Request,
  id: string,
  deps?: F20HandlerDeps,
): Promise<Response> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Billing entitlement record not found." } },
      404,
    );
  }

  const events = [
    buildCloudEvent(F20_EVENT_TYPE, F20_EVENT_SOURCE, row.id, {
      stage: "USAGE_WINDOW_AGGREGATED",
      contractId: F20_CONTRACT_ID,
      planTier: row.planTier,
      meteredUnits: row.meteredUnits,
    }),
    buildCloudEvent(F20_EVENT_TYPE, F20_EVENT_SOURCE, row.id, {
      stage: "BILLING_ENTITLEMENT_SEALED",
      contractId: F20_CONTRACT_ID,
      status: row.status,
      auditChecksum: row.auditChecksum,
    }),
  ];
  return createSseResponse(events);
}

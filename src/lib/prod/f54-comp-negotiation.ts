import "server-only";

import { randomUUID } from "node:crypto";

import type { Prisma } from "@/generated/prisma/client";
import { NextResponse } from "next/server";
import { z } from "zod";

import {
  authenticateAndAuthorize,
  type ProdAuthDeps,
  type ProdRole,
} from "@/lib/auth/prod-guard";
import {
  buildCloudEvent,
  computeChainedAuditChecksum,
  computePayloadHash,
  createSseResponse,
  jsonNoStore,
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type CompNegotiationRoleplayRow,
  PrismaCompNegotiationRoleplayRepository,
} from "@/lib/prod/batch11-repositories";

export const F54_FEATURE_CODE = "R06-F54";
export const F54_EVENT_TYPE = "com.vitatalent.r06.offer_comp_negotiation_roleplay.v1";
export const F54_EVENT_SOURCE = "/api/v2/prod/comp-negotiation";
const F54_GENESIS_CHECKSUM = "0".repeat(64);
export const F54_DEGRADED_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const PushbackScenarioIdSchema = z.enum([
  "band_cap",
  "equity_refresh_promise",
  "exploding_deadline",
  "competing_offer_proof",
  "sign_on_bridge",
]);

export type PushbackScenarioId = z.infer<typeof PushbackScenarioIdSchema>;

export const CreateCompNegotiationSchema = z.object({
  companyName: z.string().trim().min(2).max(120).optional(),
  roleTitle: z.string().trim().min(2).max(120).optional(),
  baseOfferUsd: z.number().finite().positive().max(2_000_000),
  equityAnnualUsd: z.number().finite().min(0).max(5_000_000),
  signOnUsd: z.number().finite().min(0).max(2_000_000),
  targetTotalCompUsd: z.number().finite().positive().max(10_000_000),
  competingOfferUsd: z.number().finite().min(0).max(10_000_000).optional(),
  explodingDeadlineHours: z.number().int().min(1).max(720).default(72),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchCompNegotiationSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z
    .enum(["READY", "SIMULATED", "COUNTER_SENT", "ACCEPTED", "DECLINED", "DEGRADED_FALLBACK"])
    .optional(),
  targetTotalCompUsd: z.number().finite().positive().max(10_000_000).optional(),
});

export type CreateCompNegotiationInput = z.infer<typeof CreateCompNegotiationSchema>;

export type LeverageState =
  | "STRONG_BATNA"
  | "MODERATE_BATNA"
  | "ANCHOR_BRIDGE"
  | "AT_OR_ABOVE_TARGET";

export interface PushbackScenario {
  readonly scenarioId: PushbackScenarioId;
  readonly label: string;
  readonly targetLever: "base" | "equity" | "sign_on" | "timeline" | "total_comp";
  readonly recruiterObjection: string;
  readonly batnaLeverageGuidance: string;
  readonly candidateCounterScript: string;
  readonly recommendedAskUsd: number;
  readonly escalationRisk: "low" | "medium" | "high";
}

export interface CompNegotiationResult {
  readonly companyName: string;
  readonly roleTitle: string;
  readonly baseOfferUsd: number;
  readonly equityAnnualUsd: number;
  readonly signOnUsd: number;
  readonly targetTotalCompUsd: number;
  readonly competingOfferUsd: number;
  readonly yearOneTotalCompUsd: number;
  readonly steadyStateTotalCompUsd: number;
  readonly anchorGapUsd: number;
  readonly batnaUsd: number;
  readonly batnaDeltaUsd: number;
  readonly leverageState: LeverageState;
  readonly recommendedCounter: {
    readonly baseUsd: number;
    readonly equityAnnualUsd: number;
    readonly signOnUsd: number;
    readonly totalCompYearOneUsd: number;
  };
  readonly scenarios: readonly PushbackScenario[];
  readonly scenarioCount: number;
  readonly scenarioManifestSha256: string;
  readonly degradedSlaMs: number;
  readonly withinDegradedSla: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F54HandlerDeps {
  readonly repo?: FeatureStateRepository<
    CompNegotiationRoleplayRow,
    { readonly scenarioCount: number; readonly targetTotalCompUsd: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function formatUsd(amount: number): string {
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

export function simulateCompNegotiation(
  input: CreateCompNegotiationInput,
  degraded: boolean,
  elapsedMs: number,
): CompNegotiationResult {
  const companyName = input.companyName ?? "Target Company";
  const roleTitle = input.roleTitle ?? "Senior Engineer";
  const baseOfferUsd = Math.round(input.baseOfferUsd);
  const equityAnnualUsd = Math.round(input.equityAnnualUsd);
  const signOnUsd = Math.round(input.signOnUsd);
  const targetTotalCompUsd = Math.round(input.targetTotalCompUsd);
  const competingOfferUsd = Math.round(input.competingOfferUsd ?? 0);

  const yearOneTotalCompUsd = baseOfferUsd + equityAnnualUsd + signOnUsd;
  const steadyStateTotalCompUsd = baseOfferUsd + equityAnnualUsd;
  const anchorGapUsd = targetTotalCompUsd - yearOneTotalCompUsd;
  const batnaUsd = Math.max(competingOfferUsd, steadyStateTotalCompUsd);
  const batnaDeltaUsd = competingOfferUsd > 0 ? yearOneTotalCompUsd - competingOfferUsd : 0;

  let leverageState: LeverageState;
  if (competingOfferUsd >= targetTotalCompUsd && competingOfferUsd > 0) {
    leverageState = "STRONG_BATNA";
  } else if (competingOfferUsd > 0 && competingOfferUsd >= steadyStateTotalCompUsd) {
    leverageState = "MODERATE_BATNA";
  } else if (anchorGapUsd > 0) {
    leverageState = "ANCHOR_BRIDGE";
  } else {
    leverageState = "AT_OR_ABOVE_TARGET";
  }

  const positiveGap = Math.max(anchorGapUsd, 0);
  const baseDelta = Math.round(positiveGap * 0.25);
  const equityDelta = Math.round(positiveGap * 0.45);
  const signOnDelta = positiveGap - baseDelta - equityDelta;

  const recommendedCounter = {
    baseUsd: baseOfferUsd + baseDelta,
    equityAnnualUsd: equityAnnualUsd + equityDelta,
    signOnUsd: signOnUsd + signOnDelta,
    totalCompYearOneUsd: baseOfferUsd + baseDelta + equityAnnualUsd + equityDelta + signOnUsd + signOnDelta,
  };

  const deadlineHours = input.explodingDeadlineHours ?? 72;
  const modeNote = degraded ? " [degraded deterministic cache]" : "";

  const scenarios: PushbackScenario[] = [
    {
      scenarioId: "band_cap",
      label: "Base Salary Band Cap",
      targetLever: "base",
      recruiterObjection: `Your requested base exceeds the top of our band for ${roleTitle}; ${formatUsd(baseOfferUsd)} is our ceiling.${modeNote}`,
      batnaLeverageGuidance:
        leverageState === "STRONG_BATNA"
          ? `Use your competing offer (${formatUsd(competingOfferUsd)}) to pivot from band exceptions to equity and sign-on levers.`
          : "Acknowledge internal equity bands, then request either an upper-level calibration or non-base comp.",
      candidateCounterScript: `I understand base bands are structured at ${companyName}. If ${formatUsd(baseOfferUsd)} is the hard base cap, can we bridge the remaining ${formatUsd(Math.max(positiveGap, 0))} gap via annual equity or a one-time sign-on so Year-1 lands at ${formatUsd(targetTotalCompUsd)}?`,
      recommendedAskUsd: recommendedCounter.baseUsd,
      escalationRisk: "medium",
    },
    {
      scenarioId: "equity_refresh_promise",
      label: "Unwritten Equity Refresh Promise",
      targetLever: "equity",
      recruiterObjection: `We cannot increase the initial ${formatUsd(equityAnnualUsd)}/yr grant, but top performers receive strong annual refreshers.`,
      batnaLeverageGuidance:
        "Discount unguaranteed future refreshers heavily; anchor on written Day-1 grant value and vesting schedule.",
      candidateCounterScript: `I am excited to earn strong refreshers over time, though I need to evaluate the offer on guaranteed Year-1 terms. Moving the annual equity grant from ${formatUsd(equityAnnualUsd)} to ${formatUsd(recommendedCounter.equityAnnualUsd)} makes this decision straightforward today.`,
      recommendedAskUsd: recommendedCounter.equityAnnualUsd,
      escalationRisk: "low",
    },
    {
      scenarioId: "exploding_deadline",
      label: "Exploding Offer Deadline",
      targetLever: "timeline",
      recruiterObjection: `We need a signed decision within ${deadlineHours} hours or we will have to release the headcount.`,
      batnaLeverageGuidance:
        "Stay calm and professional; request a specific extension tied to completing conversations with the hiring manager and reviewing final written numbers.",
      candidateCounterScript: `I am genuinely excited about ${companyName} and want to give this decision full diligence rather than rushing. Could we extend the deadline by 5 business days so I can review the written details alongside the hiring manager and sign with confidence?`,
      recommendedAskUsd: targetTotalCompUsd,
      escalationRisk: "high",
    },
    {
      scenarioId: "competing_offer_proof",
      label: "Request for Competing Offer Proof",
      targetLever: "total_comp",
      recruiterObjection:
        competingOfferUsd > 0
          ? `To take ${formatUsd(targetTotalCompUsd)} to comp committee, can you share the written competing offer letter showing ${formatUsd(competingOfferUsd)}?`
          : `To justify going above ${formatUsd(yearOneTotalCompUsd)}, our comp committee requires proof of a competing offer.`,
      batnaLeverageGuidance:
        "Never share confidential offer letters verbatim; offer a concise verbal summary of the total comp structure and emphasize your market value.",
      candidateCounterScript:
        competingOfferUsd > 0
          ? `Out of respect for the other company's confidentiality, I do not forward offer letters. I can confirm the competing package is ${formatUsd(competingOfferUsd)} total annual comp; if ${companyName} can reach ${formatUsd(targetTotalCompUsd)}, I am ready to withdraw from other processes and sign.`
          : `I prefer not to rely on third-party paperwork to set scope. Based on the impact expected for ${roleTitle} and market benchmarks, ${formatUsd(targetTotalCompUsd)} reflects the package where I can commit immediately.`,
      recommendedAskUsd: targetTotalCompUsd,
      escalationRisk: "medium",
    },
    {
      scenarioId: "sign_on_bridge",
      label: "Sign-On Bonus Bridge",
      targetLever: "sign_on",
      recruiterObjection: `Comp committee can hold steady on base and equity, so we would need a very strong reason to raise the ${formatUsd(signOnUsd)} sign-on.`,
      batnaLeverageGuidance:
        "Frame sign-on as a low-recurring-cost bridge that closes the Year-1 gap without breaking ongoing salary or equity bands.",
      candidateCounterScript: `Because a sign-on does not increase ongoing annual run-rate or disrupt internal bands, raising the sign-on from ${formatUsd(signOnUsd)} to ${formatUsd(recommendedCounter.signOnUsd)} cleanly bridges the Year-1 transition gap and lets me accept immediately.`,
      recommendedAskUsd: recommendedCounter.signOnUsd,
      escalationRisk: "low",
    },
  ];

  const scenarioManifestSha256 = sha256Hex(
    scenarios.map((s) => `${s.scenarioId}|${s.targetLever}|${s.recommendedAskUsd}`).join("\n"),
  );

  return {
    companyName,
    roleTitle,
    baseOfferUsd,
    equityAnnualUsd,
    signOnUsd,
    targetTotalCompUsd,
    competingOfferUsd,
    yearOneTotalCompUsd,
    steadyStateTotalCompUsd,
    anchorGapUsd,
    batnaUsd,
    batnaDeltaUsd,
    leverageState,
    recommendedCounter,
    scenarios,
    scenarioCount: scenarios.length,
    scenarioManifestSha256,
    degradedSlaMs: F54_DEGRADED_SLA_MS,
    withinDegradedSla: elapsedMs < F54_DEGRADED_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F54HandlerDeps) {
  return deps?.repo ?? new PrismaCompNegotiationRoleplayRepository();
}

function getLedger(deps?: F54HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F54HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: CompNegotiationRoleplayRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    scenarioCount: row.scenarioCount,
    targetTotalCompUsd: row.targetTotalCompUsd,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF54List(
  request: Request,
  deps?: F54HandlerDeps,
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

  const limitRaw = new URL(request.url).searchParams.get("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F54_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F54_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF54Create(
  request: Request,
  deps?: F54HandlerDeps,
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
      {
        error: {
          code: "RATE_LIMITED",
          message: "Tenant rate limit exceeded for comp negotiation roleplay",
        },
      },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
      400,
    );
  }

  const parsed = CreateCompNegotiationSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid comp negotiation roleplay payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  if (parsed.data.targetTenantId && parsed.data.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Cross-tenant resource access denied" } },
      404,
    );
  }

  const idempotencyKey =
    request.headers.get("idempotency-key")?.trim() ||
    request.headers.get("x-idempotency-key")?.trim() ||
    randomUUID();
  const payloadHash = computePayloadHash(parsed.data);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "NOT_FOUND",
            message: "Deleted comp negotiation roleplay cannot be resurrected",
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
            message: "Idempotency key already used with a different payload",
          },
        },
        409,
      );
    }
    const event = buildCloudEvent(
      F54_EVENT_TYPE,
      F54_EVENT_SOURCE,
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
      { "x-idempotency-replayed": "true" },
    );
  }

  const degraded = parsed.data.simulateDegraded || resilience.isDegraded(auth.principal.tenantId);
  if (parsed.data.simulateDegraded) {
    resilience.recordFailure(auth.principal.tenantId);
  } else {
    resilience.recordSuccess(auth.principal.tenantId);
  }

  const result = simulateCompNegotiation(parsed.data, degraded, performance.now() - startMs);
  const status = degraded ? "DEGRADED_FALLBACK" : "SIMULATED";
  const auditChecksum = computeChainedAuditChecksum(
    F54_GENESIS_CHECKSUM,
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
    scenarioCount: result.scenarioCount,
    targetTotalCompUsd: result.targetTotalCompUsd,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F54_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F54_EVENT_TYPE,
    F54_EVENT_SOURCE,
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

export async function handleF54Get(
  request: Request,
  id: string,
  deps?: F54HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Comp negotiation roleplay not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF54Patch(
  request: Request,
  id: string,
  deps?: F54HandlerDeps,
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
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } },
      400,
    );
  }

  const parsed = PatchCompNegotiationSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid comp negotiation roleplay patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Comp negotiation roleplay not found" } },
      404,
    );
  }
  if (existing.version !== parsed.data.expectedVersion) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: `Expected version ${parsed.data.expectedVersion} does not match current version ${existing.version}`,
        },
      },
      409,
    );
  }

  const nextStatus = parsed.data.status ?? existing.status;
  const nextTargetTotalCompUsd =
    parsed.data.targetTotalCompUsd !== undefined
      ? Math.round(parsed.data.targetTotalCompUsd)
      : existing.targetTotalCompUsd;
  const nextPayloadHash =
    parsed.data.targetTotalCompUsd !== undefined
      ? computePayloadHash({
          previousPayloadHash: existing.payloadHash,
          targetTotalCompUsd: nextTargetTotalCompUsd,
        })
      : existing.payloadHash;
  const nextChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    nextPayloadHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    id: existing.id,
    tenantId: auth.principal.tenantId,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash: nextPayloadHash,
    targetTotalCompUsd: nextTargetTotalCompUsd,
    payloadJson: existing.payloadJson as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(
    F54_EVENT_TYPE,
    F54_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    {
      ...serializeRow(updated),
      event,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF54Delete(
  request: Request,
  id: string,
  deps?: F54HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Comp negotiation roleplay not found" } },
      404,
    );
  }

  return jsonNoStore(
    {
      id,
      status: "ARCHIVED",
      usageRefunded: false,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF54Stream(
  request: Request,
  id: string,
  deps?: F54HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Comp negotiation roleplay not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F54_EVENT_TYPE, F54_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

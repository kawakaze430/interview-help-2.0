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
  measureLatencyMs,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  PrismaStressInterrupterSimRepository,
  type StressInterrupterSimRow,
} from "@/lib/prod/batch10-repositories";

export const F47_FEATURE_CODE = "R06-F47";
export const F47_EVENT_TYPE = "com.vitatalent.r06.stress_inoculation_interrupter_sim.v1";
export const F47_EVENT_SOURCE = "/api/v2/prod/stress-interrupter";
export const F47_MAX_TRIGGER_LATENCY_MS = 300;
const F47_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const StressToneProfileSchema = z.enum([
  "skeptical",
  "time_pressured",
  "adversarial_bar_raiser",
]);

export type StressToneProfile = z.infer<typeof StressToneProfileSchema>;

export const CandidateTurnSchema = z.object({
  text: z.string().trim().min(1).max(2000),
  durationSec: z.number().finite().positive().max(600),
  recoveredComposure: z.boolean(),
});

export type CandidateTurnInput = z.infer<typeof CandidateTurnSchema>;

export const CreateStressInterrupterSchema = z.object({
  toneProfile: StressToneProfileSchema,
  interruptionFrequencyPerMin: z.number().finite().min(0.5).max(12),
  turns: z.array(CandidateTurnSchema).min(1).max(20),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchStressInterrupterSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["ACTIVE", "PAUSED", "COMPLETED", "ARCHIVED", "DEGRADED_SAFE_LOCK"]).optional(),
  toneProfile: StressToneProfileSchema.optional(),
});

export type CreateStressInterrupterInput = z.infer<typeof CreateStressInterrupterSchema>;

export interface BargeInCue {
  readonly cueId: string;
  readonly turnIndex: number;
  readonly triggerAtSec: number;
  readonly triggerLatencyMs: number;
  readonly toneProfile: StressToneProfile;
  readonly severity: "low" | "medium" | "high";
  readonly prompt: string;
}

export interface StressInterrupterResult {
  readonly toneProfile: StressToneProfile;
  readonly interruptionFrequencyPerMin: number;
  readonly totalDurationSec: number;
  readonly interruptionCount: number;
  readonly bargeInCues: readonly BargeInCue[];
  readonly maxTriggerLatencyMs: number;
  readonly triggerSlaMs: number;
  readonly triggerSlaCompliant: boolean;
  readonly composureRecoveryScorePct: number;
  readonly recoveredTurns: number;
  readonly totalTurns: number;
  readonly stressInoculationFeedback: readonly string[];
  readonly degradedFallbackUsed: boolean;
}

export interface F47HandlerDeps {
  readonly repo?: FeatureStateRepository<
    StressInterrupterSimRow,
    { readonly toneProfile: string; readonly interruptionCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const BARGE_IN_PROMPTS: Record<StressToneProfile, readonly string[]> = {
  skeptical: [
    "Hold on — what concrete metric proves that worked?",
    "I'm not convinced yet. What failed in production?",
    "Pause there. Why should we believe that wasn't just luck?",
  ],
  time_pressured: [
    "We're short on time — give me the headline in one sentence.",
    "Skip the backstory. What was the exact outcome?",
    "Let's jump ahead: what decision did you make under the clock?",
  ],
  adversarial_bar_raiser: [
    "Stop right there — defend the biggest flaw in your design.",
    "That sounds vague. Name the trade-off you would reverse today.",
    "Push back on my objection: why didn't you choose the simpler path?",
  ],
};

function computeTriggerLatencyMs(
  toneProfile: StressToneProfile,
  turnIndex: number,
  cueOffset: number,
  degraded: boolean,
): number {
  if (degraded) {
    return 45 + ((turnIndex * 11 + cueOffset * 7) % 35);
  }
  const baseByTone: Record<StressToneProfile, number> = {
    skeptical: 135,
    time_pressured: 110,
    adversarial_bar_raiser: 165,
  };
  const jitter = (turnIndex * 17 + cueOffset * 23) % 95;
  return Math.min(F47_MAX_TRIGGER_LATENCY_MS - 1, baseByTone[toneProfile] + jitter);
}

function resolveSeverity(
  toneProfile: StressToneProfile,
  recoveredComposure: boolean,
): "low" | "medium" | "high" {
  if (toneProfile === "adversarial_bar_raiser") {
    return recoveredComposure ? "medium" : "high";
  }
  if (toneProfile === "time_pressured") {
    return recoveredComposure ? "low" : "medium";
  }
  return recoveredComposure ? "low" : "high";
}

function buildFeedback(
  toneProfile: StressToneProfile,
  recoveryRate: number,
  interruptionCount: number,
  degraded: boolean,
): string[] {
  const feedback: string[] = [];
  if (degraded) {
    feedback.push(
      "Degraded fallback active: deterministic low-latency interruption cues used without adaptive pacing.",
    );
  }
  if (recoveryRate >= 0.8) {
    feedback.push(
      `Strong composure recovery (${Math.round(recoveryRate * 100)}%) across ${interruptionCount} scheduled barge-in cues.`,
    );
  } else if (recoveryRate >= 0.5) {
    feedback.push(
      `Moderate composure recovery (${Math.round(recoveryRate * 100)}%). Anchor with a 1-second pause and state the headline metric first.`,
    );
  } else {
    feedback.push(
      `Low composure recovery (${Math.round(recoveryRate * 100)}%). Practice a reset phrase before answering follow-up challenges.`,
    );
  }

  if (toneProfile === "skeptical") {
    feedback.push("Lead with verifiable numbers, baseline-to-after deltas, and explicit risks.");
  } else if (toneProfile === "time_pressured") {
    feedback.push("Compress answers to a 15-second executive summary before offering deep-dive details.");
  } else {
    feedback.push("Acknowledge trade-offs directly and defend the constraint that drove your choice.");
  }

  return feedback;
}

/**
 * Deterministic engine for Stress-Inoculation Interrupter Sim (R06-F47).
 * Schedules barge-in interruption cues with < 300ms trigger latency SLA
 * and computes composure recovery metrics plus coaching feedback.
 */
export function evaluateStressInterrupter(
  input: CreateStressInterrupterInput,
  degraded: boolean,
): StressInterrupterResult {
  const prompts = BARGE_IN_PROMPTS[input.toneProfile];
  const intervalSec = 60 / input.interruptionFrequencyPerMin;
  const bargeInCues: BargeInCue[] = [];

  let cumulativeSec = 0;
  let totalWeight = 0;
  let recoveredWeight = 0;
  let recoveredTurns = 0;

  for (let turnIndex = 0; turnIndex < input.turns.length; turnIndex++) {
    const turn = input.turns[turnIndex];
    const wordFactor = Math.min(1.5, Math.max(0.75, turn.text.split(/\s+/).length / 20));
    const turnWeight = turn.durationSec * wordFactor;
    totalWeight += turnWeight;
    if (turn.recoveredComposure) {
      recoveredTurns += 1;
      recoveredWeight += turnWeight;
    }

    const rawCueCount = degraded
      ? 1
      : Math.max(1, Math.min(4, Math.floor(turn.durationSec / intervalSec)));
    const cueStep = turn.durationSec / (rawCueCount + 1);

    for (let cueOffset = 0; cueOffset < rawCueCount; cueOffset++) {
      const triggerAtSec = Number((cumulativeSec + cueStep * (cueOffset + 1)).toFixed(2));
      const triggerLatencyMs = computeTriggerLatencyMs(
        input.toneProfile,
        turnIndex,
        cueOffset,
        degraded,
      );
      bargeInCues.push({
        cueId: `cue-${turnIndex + 1}-${cueOffset + 1}`,
        turnIndex,
        triggerAtSec,
        triggerLatencyMs,
        toneProfile: input.toneProfile,
        severity: resolveSeverity(input.toneProfile, turn.recoveredComposure),
        prompt: prompts[(turnIndex + cueOffset) % prompts.length],
      });
    }

    cumulativeSec += turn.durationSec;
  }

  const maxTriggerLatencyMs =
    bargeInCues.length > 0 ? Math.max(...bargeInCues.map((c) => c.triggerLatencyMs)) : 0;
  const recoveryRate = totalWeight > 0 ? recoveredWeight / totalWeight : 0;
  const toneDifficultyAdjustment =
    input.toneProfile === "adversarial_bar_raiser" ? 1.05 : input.toneProfile === "time_pressured" ? 1.02 : 1;
  const composureRecoveryScorePct = Math.min(
    100,
    Math.round(recoveryRate * 1000 * toneDifficultyAdjustment) / 10,
  );

  return {
    toneProfile: input.toneProfile,
    interruptionFrequencyPerMin: input.interruptionFrequencyPerMin,
    totalDurationSec: Number(cumulativeSec.toFixed(2)),
    interruptionCount: bargeInCues.length,
    bargeInCues,
    maxTriggerLatencyMs,
    triggerSlaMs: F47_MAX_TRIGGER_LATENCY_MS,
    triggerSlaCompliant: maxTriggerLatencyMs <= F47_MAX_TRIGGER_LATENCY_MS,
    composureRecoveryScorePct,
    recoveredTurns,
    totalTurns: input.turns.length,
    stressInoculationFeedback: buildFeedback(
      input.toneProfile,
      recoveryRate,
      bargeInCues.length,
      degraded,
    ),
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F47HandlerDeps) {
  return deps?.repo ?? new PrismaStressInterrupterSimRepository();
}

function getLedger(deps?: F47HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F47HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: StressInterrupterSimRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    toneProfile: row.toneProfile,
    interruptionCount: row.interruptionCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF47List(
  request: Request,
  deps?: F47HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F47_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F47_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF47Create(
  request: Request,
  deps?: F47HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for stress interrupter" } },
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

  const parsed = CreateStressInterrupterSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid stress interrupter simulation payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted stress interrupter record cannot be resurrected" } },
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
    const event = buildCloudEvent(F47_EVENT_TYPE, F47_EVENT_SOURCE, existing.id, serializeRow(existing));
    return jsonNoStore(
      {
        ...serializeRow(existing),
        idempotentReplay: true,
        event,
        latencyMs: measureLatencyMs(startMs),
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

  const result = evaluateStressInterrupter(parsed.data, degraded);
  const status = degraded ? "DEGRADED_SAFE_LOCK" : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F47_GENESIS_CHECKSUM,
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
    toneProfile: result.toneProfile,
    interruptionCount: result.interruptionCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F47_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F47_EVENT_TYPE, F47_EVENT_SOURCE, created.id, serializeRow(created));
  return jsonNoStore(
    {
      ...serializeRow(created),
      idempotentReplay: false,
      event,
      latencyMs: measureLatencyMs(startMs),
    },
    201,
  );
}

export async function handleF47Get(
  request: Request,
  id: string,
  deps?: F47HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Stress interrupter session not found" } },
      404,
    );
  }

  return jsonNoStore({ ...serializeRow(row), latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF47Patch(
  request: Request,
  id: string,
  deps?: F47HandlerDeps,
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

  const parsed = PatchStressInterrupterSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid stress interrupter patch payload",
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
      { error: { code: "NOT_FOUND", message: "Stress interrupter session not found" } },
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
  const nextToneProfile = parsed.data.toneProfile ?? existing.toneProfile;
  const nextChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    existing.payloadHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    id: existing.id,
    tenantId: auth.principal.tenantId,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash: existing.payloadHash,
    toneProfile: nextToneProfile,
    interruptionCount: existing.interruptionCount,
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

  const event = buildCloudEvent(F47_EVENT_TYPE, F47_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF47Delete(
  request: Request,
  id: string,
  deps?: F47HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Stress interrupter session not found" } },
      404,
    );
  }

  return jsonNoStore(
    {
      id,
      status: "ARCHIVED",
      usageRefunded: false,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF47Stream(
  request: Request,
  id: string,
  deps?: F47HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Stress interrupter session not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F47_EVENT_TYPE, F47_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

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
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type PreCallGroundingSessionRow,
  PrismaPreCallGroundingSessionRepository,
} from "@/lib/prod/batch12-repositories";

export const F58_FEATURE_CODE = "R06-F58";
export const F58_EVENT_TYPE = "com.vitatalent.r06.pre_call_anxiety_grounding_mode.v1";
export const F58_EVENT_SOURCE = "/api/v2/prod/pre-call-grounding";
const F58_GENESIS_CHECKSUM = "0".repeat(64);
export const F58_DEFAULT_DURATION_SEC = 90;
export const F58_LAUNCH_SLA_MS = 1_000;
export const F58_BOX_PHASE_SEC = 4;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const CreatePreCallGroundingSchema = z.object({
  roleTitle: z.string().trim().min(2).max(120),
  companyName: z.string().trim().min(2).max(120).default("Target Company"),
  interviewType: z
    .enum(["behavioral", "technical", "system_design", "executive", "panel"])
    .default("behavioral"),
  baselineAnxiety1To10: z.number().int().min(1).max(10).default(6),
  durationSec: z.number().int().min(16).max(300).default(F58_DEFAULT_DURATION_SEC),
  topWin: z
    .string()
    .trim()
    .min(5)
    .max(300)
    .default("Delivered a high-impact project ahead of schedule with measurable outcomes."),
  focusArea: z.string().trim().min(2).max(120).default("steady pacing and clear structure"),
  notificationsMuted: z.boolean().default(true),
  fullScreenFocus: z.boolean().default(true),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchPreCallGroundingSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["READY", "ACTIVE", "COMPLETED", "DEGRADED_FALLBACK"]).optional(),
  calmReadinessPct: z.number().int().min(0).max(100).optional(),
});

export type CreatePreCallGroundingInput = z.infer<typeof CreatePreCallGroundingSchema>;

export interface BoxBreathingPhase {
  readonly phase: "inhale" | "hold_full" | "exhale" | "hold_empty" | "settle";
  readonly durationSec: number;
  readonly startSec: number;
  readonly endSec: number;
  readonly cue: string;
}

export interface BoxBreathingCycle {
  readonly cycleIndex: number;
  readonly pattern: string;
  readonly startSec: number;
  readonly endSec: number;
  readonly phases: readonly BoxBreathingPhase[];
}

export interface PreCallGroundingResult {
  readonly roleTitle: string;
  readonly companyName: string;
  readonly interviewType: CreatePreCallGroundingInput["interviewType"];
  readonly durationSec: number;
  readonly calmReadinessPct: number;
  readonly boxBreathingCadence: string;
  readonly cycles: readonly BoxBreathingCycle[];
  readonly warmupVocalPrompt: string;
  readonly confidenceAnchorStatement: string;
  readonly launchLatencyMs: number;
  readonly launchWithinSla: boolean;
  readonly zeroDistractionsVerified: boolean;
  readonly sessionDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F58HandlerDeps {
  readonly repo?: FeatureStateRepository<
    PreCallGroundingSessionRow,
    { readonly durationSec: number; readonly calmReadinessPct: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const VOCAL_PROMPTS: Record<CreatePreCallGroundingInput["interviewType"], string> = {
  behavioral:
    "Read aloud slowly once: 'In a calm, clear voice, I will anchor each answer in context, action, and measurable outcome.'",
  technical:
    "Hum gently for four seconds, then say aloud: 'I will think out loud step by step, verify edge cases, and confirm trade-offs before optimizing.'",
  system_design:
    "Drop your shoulders and say aloud: 'I will clarify requirements first, sketch the simplest reliable architecture, and scale bottlenecks intentionally.'",
  executive:
    "Exhale fully, then say aloud: 'I lead with the headline, align strategy to measurable business impact, and leave space for thoughtful dialogue.'",
  panel:
    "Slow your cadence by ten percent and say aloud: 'I will address each question directly, pause briefly before answering, and connect insights across the room.'",
};

function buildBoxBreathingCycles(totalDurationSec: number): readonly BoxBreathingCycle[] {
  const fullCycleSec = F58_BOX_PHASE_SEC * 4;
  const fullCycleCount = Math.floor(totalDurationSec / fullCycleSec);
  const remainderSec = totalDurationSec - fullCycleCount * fullCycleSec;
  const cycles: BoxBreathingCycle[] = [];
  let cursor = 0;

  for (let i = 0; i < fullCycleCount; i += 1) {
    const startSec = cursor;
    const phases: BoxBreathingPhase[] = [
      {
        phase: "inhale",
        durationSec: F58_BOX_PHASE_SEC,
        startSec,
        endSec: startSec + 4,
        cue: "Inhale steadily through your nose",
      },
      {
        phase: "hold_full",
        durationSec: F58_BOX_PHASE_SEC,
        startSec: startSec + 4,
        endSec: startSec + 8,
        cue: "Hold gently with relaxed shoulders",
      },
      {
        phase: "exhale",
        durationSec: F58_BOX_PHASE_SEC,
        startSec: startSec + 8,
        endSec: startSec + 12,
        cue: "Exhale slowly through your mouth",
      },
      {
        phase: "hold_empty",
        durationSec: F58_BOX_PHASE_SEC,
        startSec: startSec + 12,
        endSec: startSec + 16,
        cue: "Rest calmly before the next breath",
      },
    ];
    cursor += fullCycleSec;
    cycles.push({
      cycleIndex: i + 1,
      pattern: "4-4-4-4",
      startSec,
      endSec: cursor,
      phases,
    });
  }

  if (remainderSec > 0) {
    const inhaleSec = Math.max(2, Math.floor(remainderSec * 0.4));
    const exhaleSec = remainderSec - inhaleSec;
    const startSec = cursor;
    const phases: BoxBreathingPhase[] = [
      {
        phase: "inhale",
        durationSec: inhaleSec,
        startSec,
        endSec: startSec + inhaleSec,
        cue: "Final centering inhale",
      },
      {
        phase: "settle",
        durationSec: exhaleSec,
        startSec: startSec + inhaleSec,
        endSec: startSec + remainderSec,
        cue: "Long grounding exhale and posture reset",
      },
    ];
    cursor += remainderSec;
    cycles.push({
      cycleIndex: fullCycleCount + 1,
      pattern: `${inhaleSec}-${exhaleSec}-settle`,
      startSec,
      endSec: cursor,
      phases,
    });
  }

  return cycles;
}

export function buildPreCallGroundingPlan(
  input: CreatePreCallGroundingInput,
  degraded: boolean,
  launchLatencyMs = 0,
): PreCallGroundingResult {
  const durationSec = input.durationSec;
  const cycles = buildBoxBreathingCycles(durationSec);
  const zeroDistractionsVerified = input.notificationsMuted && input.fullScreenFocus;
  const launchWithinSla = launchLatencyMs < F58_LAUNCH_SLA_MS;

  const anxietyPenalty = Math.max(0, input.baselineAnxiety1To10 - 3) * 4;
  const durationBonus = Math.min(20, Math.round((durationSec / F58_DEFAULT_DURATION_SEC) * 20));
  const distractionBonus = zeroDistractionsVerified ? 10 : 0;
  const degradedPenalty = degraded ? 6 : 0;
  const calmReadinessPct = Math.max(
    40,
    Math.min(100, 74 - anxietyPenalty + durationBonus + distractionBonus - degradedPenalty),
  );

  const confidenceAnchorStatement =
    `I earned this ${input.roleTitle} conversation at ${input.companyName}. ` +
    `My proof point: ${input.topWin} Today I bring ${input.focusArea}.`;

  const warmupVocalPrompt = VOCAL_PROMPTS[input.interviewType];
  const sessionDigestSha256 = sha256Hex(
    `${input.roleTitle}|${input.companyName}|${input.interviewType}|${durationSec}|${calmReadinessPct}|${zeroDistractionsVerified}`,
  );

  return {
    roleTitle: input.roleTitle,
    companyName: input.companyName,
    interviewType: input.interviewType,
    durationSec,
    calmReadinessPct,
    boxBreathingCadence: "4-4-4-4",
    cycles,
    warmupVocalPrompt,
    confidenceAnchorStatement,
    launchLatencyMs,
    launchWithinSla,
    zeroDistractionsVerified,
    sessionDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F58HandlerDeps) {
  return deps?.repo ?? new PrismaPreCallGroundingSessionRepository();
}

function getLedger(deps?: F58HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F58HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: PreCallGroundingSessionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    durationSec: row.durationSec,
    calmReadinessPct: row.calmReadinessPct,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF58List(
  request: Request,
  deps?: F58HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore({ error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } }, 429);
  }

  const limitRaw = new URL(request.url).searchParams.get("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F58_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F58_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF58Create(
  request: Request,
  deps?: F58HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for grounding mode" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreatePreCallGroundingSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid pre-call grounding payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted grounding session cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F58_EVENT_TYPE, F58_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const launchLatencyMs = measureLatencyMs(startMs);
  const result = buildPreCallGroundingPlan(parsed.data, degraded, launchLatencyMs);
  const status = degraded ? "DEGRADED_FALLBACK" : "READY";
  const auditChecksum = computeChainedAuditChecksum(
    F58_GENESIS_CHECKSUM,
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
    durationSec: result.durationSec,
    calmReadinessPct: result.calmReadinessPct,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F58_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F58_EVENT_TYPE, F58_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF58Get(
  request: Request,
  id: string,
  deps?: F58HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Pre-call grounding session not found" } }, 404);
  }
  return jsonNoStore({ ...serializeRow(row), latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF58Patch(
  request: Request,
  id: string,
  deps?: F58HandlerDeps,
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
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = PatchPreCallGroundingSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid pre-call grounding patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Pre-call grounding session not found" } }, 404);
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
  const nextCalmReadinessPct = parsed.data.calmReadinessPct ?? existing.calmReadinessPct;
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
    calmReadinessPct: nextCalmReadinessPct,
    payloadHash: existing.payloadHash,
    payloadJson: existing.payloadJson as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F58_EVENT_TYPE, F58_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore({ ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) }, 200);
}

export async function handleF58Delete(
  request: Request,
  id: string,
  deps?: F58HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Pre-call grounding session not found" } }, 404);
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

export async function handleF58Stream(
  request: Request,
  id: string,
  deps?: F58HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Pre-call grounding session not found" } }, 404);
  }

  const event = buildCloudEvent(F58_EVENT_TYPE, F58_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

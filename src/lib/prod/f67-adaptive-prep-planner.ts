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
  type AdaptivePrepPlanRow,
  PrismaAdaptivePrepPlanRepository,
} from "@/lib/prod/batch14-repositories";

export const F67_FEATURE_CODE = "R06-F67";
export const F67_EVENT_TYPE = "com.vitatalent.r06.adaptive_7_14_30_day_loop_prep_planner.v1";
export const F67_EVENT_SOURCE = "/api/v2/prod/adaptive-prep-planner";
const F67_GENESIS_CHECKSUM = "0".repeat(64);
const DAY_MS = 86_400_000;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const SkillGapSchema = z.object({
  topic: z.string().trim().min(2).max(120),
  severity: z.enum(["HIGH", "MEDIUM", "LOW"]),
  estimatedMinutes: z.number().int().min(15).max(240).default(45),
});

export const CreateAdaptivePrepPlanSchema = z.object({
  targetRole: z.string().trim().min(2).max(120),
  horizonDays: z.union([z.literal(7), z.literal(14), z.literal(30)]),
  interviewDateIso: z.string().datetime(),
  dailyMinutesBudget: z.number().int().min(20).max(240).default(60),
  skippedDayIndices: z.array(z.number().int().min(1).max(30)).max(15).default([]),
  gaps: z.array(SkillGapSchema).min(1).max(20),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchAdaptivePrepPlanSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["ACTIVE", "REBALANCED", "COMPLETED", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateAdaptivePrepPlanInput = z.infer<typeof CreateAdaptivePrepPlanSchema>;

export interface PrepDayBlock {
  readonly dayNumber: number;
  readonly dateIso: string;
  readonly focusTopic: string;
  readonly allocatedMinutes: number;
  readonly rebalancedFromSkipped: boolean;
}

export interface AdaptivePrepPlanResult {
  readonly targetRole: string;
  readonly horizonDays: number;
  readonly scheduledDaysCount: number;
  readonly rebalancedDaysCount: number;
  readonly within3sSla: boolean;
  readonly schedule: readonly PrepDayBlock[];
  readonly scheduleDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F67HandlerDeps {
  readonly repo?: FeatureStateRepository<
    AdaptivePrepPlanRow,
    { readonly horizonDays: number; readonly scheduledDaysCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const SEVERITY_WEIGHT: Record<"HIGH" | "MEDIUM" | "LOW", number> = {
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
};

export function generateAdaptivePrepPlan(
  input: CreateAdaptivePrepPlanInput,
  degraded: boolean,
): AdaptivePrepPlanResult {
  const start = performance.now();
  const interviewMs = Date.parse(input.interviewDateIso);
  const startMs = interviewMs - input.horizonDays * DAY_MS;
  const skipped = new Set(input.skippedDayIndices);

  const sortedGaps = [...input.gaps].sort(
    (a, b) => SEVERITY_WEIGHT[b.severity] - SEVERITY_WEIGHT[a.severity],
  );

  const schedule: PrepDayBlock[] = [];
  let rebalancedDaysCount = 0;
  let gapIdx = 0;

  for (let day = 1; day <= input.horizonDays; day += 1) {
    if (skipped.has(day)) {
      rebalancedDaysCount += 1;
      continue;
    }
    const gap = sortedGaps[gapIdx % sortedGaps.length]!;
    gapIdx += 1;

    const allocated = degraded
      ? Math.min(input.dailyMinutesBudget, 30)
      : Math.min(input.dailyMinutesBudget, gap.estimatedMinutes);

    schedule.push({
      dayNumber: day,
      dateIso: new Date(startMs + (day - 1) * DAY_MS).toISOString(),
      focusTopic: gap.topic,
      allocatedMinutes: allocated,
      rebalancedFromSkipped: rebalancedDaysCount > 0,
    });
  }

  const elapsedMs = performance.now() - start;
  const scheduleDigestSha256 = sha256Hex(
    `${input.targetRole}|${input.horizonDays}|${schedule.map((s) => `${s.dayNumber}:${s.focusTopic}`).join(",")}`,
  );

  return {
    targetRole: input.targetRole,
    horizonDays: input.horizonDays,
    scheduledDaysCount: schedule.length,
    rebalancedDaysCount,
    within3sSla: elapsedMs < 3_000,
    schedule,
    scheduleDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F67HandlerDeps) {
  return deps?.repo ?? new PrismaAdaptivePrepPlanRepository();
}

function getLedger(deps?: F67HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F67HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: AdaptivePrepPlanRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    horizonDays: row.horizonDays,
    scheduledDaysCount: row.scheduledDaysCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF67List(
  request: Request,
  deps?: F67HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F67_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F67_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF67Create(
  request: Request,
  deps?: F67HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for adaptive prep planner" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateAdaptivePrepPlanSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid adaptive prep plan payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted adaptive prep plan cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F67_EVENT_TYPE, F67_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = generateAdaptivePrepPlan(parsed.data, degraded);
  const status = degraded
    ? "DEGRADED_FALLBACK"
    : result.rebalancedDaysCount > 0
      ? "REBALANCED"
      : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F67_GENESIS_CHECKSUM,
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
    horizonDays: result.horizonDays,
    scheduledDaysCount: result.scheduledDaysCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F67_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F67_EVENT_TYPE, F67_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF67Get(
  request: Request,
  id: string,
  deps?: F67HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Adaptive prep plan not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF67Patch(
  request: Request,
  id: string,
  deps?: F67HandlerDeps,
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

  const parsed = PatchAdaptivePrepPlanSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid adaptive prep plan patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Adaptive prep plan not found" } }, 404);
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
    payloadJson: existing.payloadJson as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore({ error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } }, 409);
  }

  const event = buildCloudEvent(F67_EVENT_TYPE, F67_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF67Delete(
  request: Request,
  id: string,
  deps?: F67HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Adaptive prep plan not found" } }, 404);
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

export async function handleF67Stream(
  request: Request,
  id: string,
  deps?: F67HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Adaptive prep plan not found" } }, 404);
  }

  const event = buildCloudEvent(F67_EVENT_TYPE, F67_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

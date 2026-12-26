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
  PrismaWeakSpotScheduleRepository,
  type WeakSpotScheduleRow,
} from "@/lib/prod/batch12-repositories";

export const F56_FEATURE_CODE = "R06-F56";
export const F56_EVENT_TYPE = "com.vitatalent.r06.spaced_repetition_weak_spot_scheduler.v1";
export const F56_EVENT_SOURCE = "/api/v2/prod/weak-spot-scheduler";
const F56_GENESIS_CHECKSUM = "0".repeat(64);
export const F56_AUTO_REQUEUE_THRESHOLD_PCT = 70;
export const F56_MIN_EASINESS_FACTOR = 1.3;
export const F56_DAILY_QUEUE_BUDGET_MINUTES = 10;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const DrillItemSchema = z.object({
  conceptId: z.string().trim().min(1).max(120),
  title: z.string().trim().min(2).max(200),
  scorePct: z.number().min(0).max(100),
  previousEasiness: z.number().min(F56_MIN_EASINESS_FACTOR).max(4.0).default(2.5),
  previousIntervalDays: z.number().int().min(0).max(365).default(0),
  repetitions: z.number().int().min(0).max(100).default(0),
  estimatedMinutes: z.number().int().min(1).max(F56_DAILY_QUEUE_BUDGET_MINUTES).default(2),
});

export const CreateWeakSpotScheduleSchema = z.object({
  interviewDateIso: z.string().trim().datetime(),
  drills: z.array(DrillItemSchema).min(1).max(50),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchWeakSpotScheduleSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["SCHEDULED", "REQUEUE_ACTIVE", "MASTERED", "DEGRADED_FALLBACK"]).optional(),
});

export type CreateWeakSpotScheduleInput = z.infer<typeof CreateWeakSpotScheduleSchema>;

export interface ScheduledDrillItem {
  readonly conceptId: string;
  readonly title: string;
  readonly scorePct: number;
  readonly qualityScore: number;
  readonly easinessFactor: number;
  readonly intervalDays: number;
  readonly repetitions: number;
  readonly autoRequeued: boolean;
  readonly estimatedMinutes: number;
  readonly nextReviewAt: string;
}

export interface DailyMicroDrillQueue {
  readonly budgetMinutes: number;
  readonly totalMinutes: number;
  readonly drills: readonly ScheduledDrillItem[];
}

export interface WeakSpotScheduleResult {
  readonly interviewDateIso: string;
  readonly totalDrillsCount: number;
  readonly autoRequeuedCount: number;
  readonly averageScorePct: number;
  readonly scheduledDrills: readonly ScheduledDrillItem[];
  readonly dailyMicroDrillQueue: DailyMicroDrillQueue;
  readonly scheduleSnapshotSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F56HandlerDeps {
  readonly repo?: FeatureStateRepository<
    WeakSpotScheduleRow,
    { readonly autoRequeuedCount: number; readonly totalDrillsCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

/**
 * Deterministic SuperMemo SM-2 weak-spot scheduler.
 * Any drill with scorePct < 70 is automatically requeued (intervalDays: 1, repetitions: 0)
 * ahead of interviewDateIso and prioritized into the 10-minute daily micro-drill queue.
 */
export function computeWeakSpotSchedule(
  input: CreateWeakSpotScheduleInput,
  degraded: boolean,
  referenceNowMs?: number,
): WeakSpotScheduleResult {
  const interviewMs = Date.parse(input.interviewDateIso);
  const baseMs = referenceNowMs ?? Math.min(Date.now(), interviewMs - DAY_MS);

  const scheduledDrills: ScheduledDrillItem[] = input.drills.map((drill) => {
    const qualityScore = Math.min(5, Math.max(0, Math.round(drill.scorePct / 20)));
    const rawEasiness =
      drill.previousEasiness +
      (0.1 - (5 - qualityScore) * (0.08 + (5 - qualityScore) * 0.02));
    const easinessFactor = Math.max(
      F56_MIN_EASINESS_FACTOR,
      Number(rawEasiness.toFixed(2)),
    );

    const autoRequeued = drill.scorePct < F56_AUTO_REQUEUE_THRESHOLD_PCT;
    let intervalDays: number;
    let repetitions: number;

    if (autoRequeued) {
      intervalDays = 1;
      repetitions = 0;
    } else if (drill.repetitions === 0) {
      intervalDays = 1;
      repetitions = 1;
    } else if (drill.repetitions === 1) {
      intervalDays = 6;
      repetitions = 2;
    } else {
      intervalDays = Math.max(
        1,
        Math.round(Math.max(1, drill.previousIntervalDays) * easinessFactor),
      );
      repetitions = drill.repetitions + 1;
    }

    let dueMs = baseMs + intervalDays * DAY_MS;
    if (autoRequeued && Number.isFinite(interviewMs) && dueMs >= interviewMs) {
      dueMs = Math.max(baseMs, interviewMs - HOUR_MS);
    }

    return {
      conceptId: drill.conceptId,
      title: drill.title,
      scorePct: drill.scorePct,
      qualityScore,
      easinessFactor,
      intervalDays,
      repetitions,
      autoRequeued,
      estimatedMinutes: drill.estimatedMinutes,
      nextReviewAt: new Date(dueMs).toISOString(),
    };
  });

  const prioritized = [...scheduledDrills].sort((a, b) => {
    if (a.autoRequeued !== b.autoRequeued) return a.autoRequeued ? -1 : 1;
    if (a.scorePct !== b.scorePct) return a.scorePct - b.scorePct;
    if (a.intervalDays !== b.intervalDays) return a.intervalDays - b.intervalDays;
    return a.conceptId.localeCompare(b.conceptId);
  });

  const queueDrills: ScheduledDrillItem[] = [];
  let totalMinutes = 0;
  for (const item of prioritized) {
    if (totalMinutes + item.estimatedMinutes <= F56_DAILY_QUEUE_BUDGET_MINUTES) {
      queueDrills.push(item);
      totalMinutes += item.estimatedMinutes;
    }
  }

  const autoRequeuedCount = prioritized.filter((d) => d.autoRequeued).length;
  const totalDrillsCount = prioritized.length;
  const averageScorePct = Math.round(
    prioritized.reduce((sum, d) => sum + d.scorePct, 0) / totalDrillsCount,
  );

  const scheduleSnapshotSha256 = sha256Hex(
    `${input.interviewDateIso}|${prioritized
      .map((d) => `${d.conceptId}:${d.scorePct}:${d.easinessFactor}:${d.intervalDays}:${d.repetitions}:${d.autoRequeued}`)
      .join(",")}`,
  );

  return {
    interviewDateIso: input.interviewDateIso,
    totalDrillsCount,
    autoRequeuedCount,
    averageScorePct,
    scheduledDrills: prioritized,
    dailyMicroDrillQueue: {
      budgetMinutes: F56_DAILY_QUEUE_BUDGET_MINUTES,
      totalMinutes,
      drills: queueDrills,
    },
    scheduleSnapshotSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F56HandlerDeps) {
  return deps?.repo ?? new PrismaWeakSpotScheduleRepository();
}

function getLedger(deps?: F56HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F56HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: WeakSpotScheduleRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    autoRequeuedCount: row.autoRequeuedCount,
    totalDrillsCount: row.totalDrillsCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF56List(
  request: Request,
  deps?: F56HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F56_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F56_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF56Create(
  request: Request,
  deps?: F56HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for weak-spot scheduler" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateWeakSpotScheduleSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid weak-spot schedule payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted weak-spot schedule cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F56_EVENT_TYPE, F56_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = computeWeakSpotSchedule(parsed.data, degraded);
  const status = degraded
    ? "DEGRADED_FALLBACK"
    : result.autoRequeuedCount > 0
      ? "REQUEUE_ACTIVE"
      : "SCHEDULED";

  const auditChecksum = computeChainedAuditChecksum(
    F56_GENESIS_CHECKSUM,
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
    autoRequeuedCount: result.autoRequeuedCount,
    totalDrillsCount: result.totalDrillsCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F56_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F56_EVENT_TYPE, F56_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF56Get(
  request: Request,
  id: string,
  deps?: F56HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Weak-spot schedule not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF56Patch(
  request: Request,
  id: string,
  deps?: F56HandlerDeps,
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

  const parsed = PatchWeakSpotScheduleSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid weak-spot schedule patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Weak-spot schedule not found" } }, 404);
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

  const event = buildCloudEvent(F56_EVENT_TYPE, F56_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF56Delete(
  request: Request,
  id: string,
  deps?: F56HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Weak-spot schedule not found" } }, 404);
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

export async function handleF56Stream(
  request: Request,
  id: string,
  deps?: F56HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Weak-spot schedule not found" } }, 404);
  }

  const event = buildCloudEvent(F56_EVENT_TYPE, F56_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

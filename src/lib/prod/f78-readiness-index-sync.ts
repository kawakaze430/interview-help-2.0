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
  PrismaReadinessIndexSyncRepository,
  type ReadinessIndexSyncRow,
} from "@/lib/prod/batch16-repositories";

export const F78_FEATURE_CODE = "R06-F78";
export const F78_EVENT_TYPE = "com.vitatalent.r06.longitudinal_readiness_index_p7_sync.v1";
export const F78_EVENT_SOURCE = "/api/v2/prod/readiness-index-sync";
const F78_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const MilestoneSchema = z
  .object({
    domain: z.string().trim().min(2).max(80),
    scorePct: z.number().min(0).max(100),
    weight: z.number().positive().max(10).default(1),
    recordedAtIso: z.string().datetime(),
  })
  .strict();

export const CreateReadinessIndexSyncSchema = z
  .object({
    milestones: z.array(MilestoneSchema).min(1).max(200),
    optInP7Sync: z.boolean().default(false),
    allowEmployerAccess: z.literal(false).default(false),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .strict();

export const PatchReadinessIndexSyncSchema = z
  .object({
    expectedVersion: z.number().int().min(1),
    status: z.enum(["SYNCED", "OPTED_OUT", "DEGRADED_FALLBACK"]).optional(),
    optInP7Sync: z.boolean().optional(),
    allowEmployerAccess: z.literal(false).optional(),
    milestones: z.array(MilestoneSchema).min(1).max(200).optional(),
  })
  .strict();

export type MilestoneInput = z.infer<typeof MilestoneSchema>;
export type CreateReadinessIndexSyncInput = z.infer<typeof CreateReadinessIndexSyncSchema>;

export interface AnonymizedMilestoneBadge {
  readonly domain: string;
  readonly scoreBand: "MASTERED" | "PROFICIENT" | "DEVELOPING" | "FOUNDATIONAL";
  readonly recordedMonth: string;
}

export interface ReadinessIndexSyncResult {
  readonly readinessIndexScore: number;
  readonly milestoneCount: number;
  readonly trendSlopePerMilestone: number;
  readonly trendDirection: "IMPROVING" | "STABLE" | "DECLINING";
  readonly optInSyncEnabled: boolean;
  readonly employerLeakZero: true;
  readonly employerVisibleFields: readonly [];
  readonly anonymizedBadges: readonly AnonymizedMilestoneBadge[];
  readonly p7SyncDigestSha256: string | null;
  readonly degradedFallbackUsed: boolean;
}

export interface F78HandlerDeps {
  readonly repo?: FeatureStateRepository<
    ReadinessIndexSyncRow,
    {
      readonly readinessIndexScore: number;
      readonly optInSyncEnabled: boolean;
      readonly employerLeakZero: boolean;
    }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function round2(value: number): number {
  return Math.round(value * 100) / 100;
}

function classifyScoreBand(scorePct: number): AnonymizedMilestoneBadge["scoreBand"] {
  if (scorePct >= 85) return "MASTERED";
  if (scorePct >= 70) return "PROFICIENT";
  if (scorePct >= 50) return "DEVELOPING";
  return "FOUNDATIONAL";
}

function computeLinearSlope(values: readonly number[]): number {
  const n = values.length;
  if (n < 2) return 0;
  let sumX = 0;
  let sumY = 0;
  let sumXY = 0;
  let sumXX = 0;
  for (let i = 0; i < n; i++) {
    const y = values[i]!;
    sumX += i;
    sumY += y;
    sumXY += i * y;
    sumXX += i * i;
  }
  const denom = n * sumXX - sumX * sumX;
  if (denom === 0) return 0;
  return round2((n * sumXY - sumX * sumY) / denom);
}

export function computeReadinessIndexSync(
  milestones: readonly MilestoneInput[],
  optInP7Sync: boolean,
  degraded: boolean,
): ReadinessIndexSyncResult {
  const sorted = [...milestones].sort((a, b) => {
    const tDiff = Date.parse(a.recordedAtIso) - Date.parse(b.recordedAtIso);
    if (tDiff !== 0) return tDiff;
    return a.domain.localeCompare(b.domain);
  });

  let weightedSum = 0;
  let weightTotal = 0;
  const scores: number[] = [];
  const anonymizedBadges: AnonymizedMilestoneBadge[] = [];

  for (const m of sorted) {
    weightedSum += m.scorePct * m.weight;
    weightTotal += m.weight;
    scores.push(m.scorePct);
    anonymizedBadges.push({
      domain: m.domain,
      scoreBand: classifyScoreBand(m.scorePct),
      recordedMonth: m.recordedAtIso.slice(0, 7),
    });
  }

  const readinessIndexScore = weightTotal > 0 ? round2(weightedSum / weightTotal) : 0;
  const trendSlopePerMilestone = computeLinearSlope(scores);
  const trendDirection: ReadinessIndexSyncResult["trendDirection"] =
    trendSlopePerMilestone > 0.5
      ? "IMPROVING"
      : trendSlopePerMilestone < -0.5
        ? "DECLINING"
        : "STABLE";

  const p7SyncDigestSha256 = optInP7Sync
    ? sha256Hex(
        JSON.stringify({
          readinessIndexScore,
          trendDirection,
          anonymizedBadges,
          employerLeakZero: true,
        }),
      )
    : null;

  return {
    readinessIndexScore,
    milestoneCount: sorted.length,
    trendSlopePerMilestone,
    trendDirection,
    optInSyncEnabled: optInP7Sync,
    employerLeakZero: true,
    employerVisibleFields: [],
    anonymizedBadges,
    p7SyncDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F78HandlerDeps) {
  return deps?.repo ?? new PrismaReadinessIndexSyncRepository();
}

function getLedger(deps?: F78HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F78HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: ReadinessIndexSyncRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    readinessIndexScore: row.readinessIndexScore,
    optInSyncEnabled: row.optInSyncEnabled,
    employerLeakZero: row.employerLeakZero,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF78List(
  request: Request,
  deps?: F78HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F78_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F78_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF78Create(
  request: Request,
  deps?: F78HandlerDeps,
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
          message: "Tenant rate limit exceeded for readiness index sync",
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

  const parsed = CreateReadinessIndexSyncSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message:
            "Invalid readiness index payload (employer access is strictly prohibited and must be false)",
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
        { error: { code: "NOT_FOUND", message: "Archived readiness index cannot be resurrected" } },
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
    const event = buildCloudEvent(F78_EVENT_TYPE, F78_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = computeReadinessIndexSync(parsed.data.milestones, parsed.data.optInP7Sync, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : parsed.data.optInP7Sync ? "SYNCED" : "OPTED_OUT";
  const auditChecksum = computeChainedAuditChecksum(
    F78_GENESIS_CHECKSUM,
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
    readinessIndexScore: result.readinessIndexScore,
    optInSyncEnabled: result.optInSyncEnabled,
    employerLeakZero: true,
    payloadJson: {
      milestones: parsed.data.milestones,
      optInP7Sync: parsed.data.optInP7Sync,
      allowEmployerAccess: false,
    } as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F78_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F78_EVENT_TYPE, F78_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF78Get(
  request: Request,
  id: string,
  deps?: F78HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Readiness index record not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF78Patch(
  request: Request,
  id: string,
  deps?: F78HandlerDeps,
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

  const parsed = PatchReadinessIndexSyncSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid readiness index patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Readiness index record not found" } }, 404);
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

  const prevPayload = existing.payloadJson as unknown as {
    milestones: readonly MilestoneInput[];
    optInP7Sync: boolean;
    allowEmployerAccess: false;
  };
  const nextMilestones = parsed.data.milestones ?? prevPayload.milestones;
  const nextOptIn = parsed.data.optInP7Sync ?? prevPayload.optInP7Sync;
  const nextResult = computeReadinessIndexSync(
    nextMilestones,
    nextOptIn,
    existing.degradedFallbackUsed,
  );
  const nextPayload = {
    milestones: nextMilestones,
    optInP7Sync: nextOptIn,
    allowEmployerAccess: false as const,
  };
  const nextStatus =
    parsed.data.status ??
    (existing.degradedFallbackUsed
      ? "DEGRADED_FALLBACK"
      : nextOptIn
        ? "SYNCED"
        : "OPTED_OUT");
  const nextPayloadHash = computePayloadHash(nextPayload);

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
    readinessIndexScore: nextResult.readinessIndexScore,
    optInSyncEnabled: nextResult.optInSyncEnabled,
    employerLeakZero: true,
    payloadJson: nextPayload as unknown as Prisma.InputJsonValue,
    resultJson: nextResult as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(F78_EVENT_TYPE, F78_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF78Delete(
  request: Request,
  id: string,
  deps?: F78HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Readiness index record not found" } }, 404);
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

export async function handleF78Stream(
  request: Request,
  id: string,
  deps?: F78HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Readiness index record not found" } }, 404);
  }

  const event = buildCloudEvent(F78_EVENT_TYPE, F78_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

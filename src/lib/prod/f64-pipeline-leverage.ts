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
  type PipelineLeveragePlanRow,
  PrismaPipelineLeveragePlanRepository,
} from "@/lib/prod/batch13-repositories";

export const F64_FEATURE_CODE = "R06-F64";
export const F64_EVENT_TYPE = "com.vitatalent.r06.pipeline_leverage_offer_deadline_planner.v1";
export const F64_EVENT_SOURCE = "/api/v2/prod/pipeline-leverage";
const F64_GENESIS_CHECKSUM = "0".repeat(64);
const DAY_MS = 86_400_000;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const ActiveLoopSchema = z.object({
  company: z.string().trim().min(2).max(120),
  stage: z.enum(["SCREEN", "TECH", "ONSITE", "FINAL", "OFFER"]),
  expectedDecisionDateIso: z.string().datetime(),
  offerDeadlineDateIso: z.string().datetime().optional(),
  priorityRank: z.number().int().min(1).max(10).default(1),
});

export const CreatePipelineLeverageSchema = z.object({
  targetAlignmentWeekIso: z.string().datetime(),
  loops: z.array(ActiveLoopSchema).min(2).max(12),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchPipelineLeverageSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["PLANNED", "ALIGNED", "COLLISION_ALERT", "DEGRADED_FALLBACK"]).optional(),
});

export type CreatePipelineLeverageInput = z.infer<typeof CreatePipelineLeverageSchema>;

export interface LoopRecommendation {
  readonly company: string;
  readonly stage: string;
  readonly deltaDaysFromTarget: number;
  readonly action: "ACCELERATE" | "HOLD_PACE" | "EXTEND_DEADLINE";
  readonly rationale: string;
}

export interface DeadlineCollision {
  readonly earlierCompany: string;
  readonly laterCompany: string;
  readonly gapDays: number;
  readonly severity: "HIGH" | "MEDIUM";
}

export interface PipelineLeverageResult {
  readonly targetAlignmentWeekIso: string;
  readonly activeLoopsCount: number;
  readonly collisionCount: number;
  readonly collisions: readonly DeadlineCollision[];
  readonly recommendations: readonly LoopRecommendation[];
  readonly planDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F64HandlerDeps {
  readonly repo?: FeatureStateRepository<
    PipelineLeveragePlanRow,
    { readonly activeLoopsCount: number; readonly collisionCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

export function solvePipelineLeverage(
  input: CreatePipelineLeverageInput,
  degraded: boolean,
): PipelineLeverageResult {
  const targetMs = Date.parse(input.targetAlignmentWeekIso);
  const recommendations: LoopRecommendation[] = input.loops.map((loop) => {
    const decisionMs = Date.parse(loop.expectedDecisionDateIso);
    const deltaDays = Math.round((decisionMs - targetMs) / DAY_MS);

    let action: LoopRecommendation["action"] = "HOLD_PACE";
    let rationale = "Expected decision lands within the target alignment week.";
    if (deltaDays > 4) {
      action = "ACCELERATE";
      rationale = `Decision is ${deltaDays} days late; request earlier final-round slot.`;
    } else if (deltaDays < -3) {
      action = "EXTEND_DEADLINE";
      rationale = `Decision arrives ${Math.abs(deltaDays)} days early; ask recruiter for a brief extension.`;
    }

    return {
      company: loop.company,
      stage: loop.stage,
      deltaDaysFromTarget: deltaDays,
      action,
      rationale,
    };
  });

  const collisions: DeadlineCollision[] = [];
  if (!degraded) {
    for (let i = 0; i < input.loops.length; i += 1) {
      const a = input.loops[i]!;
      const aDeadlineMs = a.offerDeadlineDateIso ? Date.parse(a.offerDeadlineDateIso) : null;
      if (aDeadlineMs === null) continue;
      for (let j = 0; j < input.loops.length; j += 1) {
        if (i === j) continue;
        const b = input.loops[j]!;
        const bDecisionMs = Date.parse(b.expectedDecisionDateIso);
        if (bDecisionMs > aDeadlineMs) {
          const gapDays = Math.round((bDecisionMs - aDeadlineMs) / DAY_MS);
          collisions.push({
            earlierCompany: a.company,
            laterCompany: b.company,
            gapDays,
            severity: gapDays >= 5 ? "HIGH" : "MEDIUM",
          });
        }
      }
    }
  }

  const planDigestSha256 = sha256Hex(
    `${input.targetAlignmentWeekIso}|${recommendations.map((r) => `${r.company}:${r.action}`).join(",")}`,
  );

  return {
    targetAlignmentWeekIso: input.targetAlignmentWeekIso,
    activeLoopsCount: input.loops.length,
    collisionCount: collisions.length,
    collisions,
    recommendations,
    planDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F64HandlerDeps) {
  return deps?.repo ?? new PrismaPipelineLeveragePlanRepository();
}

function getLedger(deps?: F64HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F64HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: PipelineLeveragePlanRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    activeLoopsCount: row.activeLoopsCount,
    collisionCount: row.collisionCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF64List(
  request: Request,
  deps?: F64HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F64_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F64_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF64Create(
  request: Request,
  deps?: F64HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for pipeline leverage" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreatePipelineLeverageSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid pipeline leverage payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted pipeline leverage plan cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F64_EVENT_TYPE, F64_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = solvePipelineLeverage(parsed.data, degraded);
  const status = degraded
    ? "DEGRADED_FALLBACK"
    : result.collisionCount > 0
      ? "COLLISION_ALERT"
      : "ALIGNED";
  const auditChecksum = computeChainedAuditChecksum(
    F64_GENESIS_CHECKSUM,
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
    activeLoopsCount: result.activeLoopsCount,
    collisionCount: result.collisionCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F64_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F64_EVENT_TYPE, F64_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF64Get(
  request: Request,
  id: string,
  deps?: F64HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Pipeline leverage plan not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF64Patch(
  request: Request,
  id: string,
  deps?: F64HandlerDeps,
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

  const parsed = PatchPipelineLeverageSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid pipeline leverage patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Pipeline leverage plan not found" } }, 404);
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

  const event = buildCloudEvent(F64_EVENT_TYPE, F64_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF64Delete(
  request: Request,
  id: string,
  deps?: F64HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Pipeline leverage plan not found" } }, 404);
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

export async function handleF64Stream(
  request: Request,
  id: string,
  deps?: F64HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Pipeline leverage plan not found" } }, 404);
  }

  const event = buildCloudEvent(F64_EVENT_TYPE, F64_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

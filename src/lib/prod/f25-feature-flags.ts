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
  type ExperimentAssignmentRow,
  PrismaExperimentAssignmentRepository,
} from "@/lib/prod/batch05-repositories";

export const F25_FEATURE_CODE = "R06-F25";
export const F25_OWNER_ID = "OWN-14";
export const F25_CONTRACT_REF = "contracts.telemetry.otel.v1";
export const F25_EVENT_TYPE =
  "com.vitatalent.r06.r16_feature_flags_controlled_rollout_sdk.v1";
export const F25_EVENT_SOURCE = "/api/v2/prod/feature-flags";
export const F25_LOCAL_EVAL_SLA_MS = 2;
export const F25_DEGRADED_SLA_MS = 500;
const F25_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const FlagVariantSchema = z.object({
  key: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/),
  weightBps: z.number().int().min(0).max(10_000),
});

export const CreateFeatureFlagSchema = z
  .object({
    flagKey: z
      .string()
      .trim()
      .min(1)
      .max(120)
      .regex(/^[a-zA-Z0-9._:-]+$/),
    subjectId: z.string().trim().min(1).max(128),
    variants: z.array(FlagVariantSchema).min(1).max(20),
    fallbackVariant: z
      .string()
      .trim()
      .min(1)
      .max(64)
      .default("control"),
    rolloutPctBps: z.number().int().min(0).max(10_000).default(10_000),
    killSwitchEnabled: z.boolean().default(false),
    allowlistTenantIds: z.array(z.string().trim().min(1).max(128)).max(200).default([]),
    allowlistVariant: z.string().trim().min(1).max(64).optional(),
    simulateDegraded: z.boolean().default(false),
    targetTenantId: z.string().trim().min(1).max(128).optional(),
  })
  .superRefine((val, ctx) => {
    const totalWeight = val.variants.reduce((sum, variant) => sum + variant.weightBps, 0);
    if (totalWeight > 10_000) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["variants"],
        message: "Sum of variant weightBps must not exceed 10000 basis points",
      });
    }
    const uniqueKeys = new Set(val.variants.map((v) => v.key));
    if (uniqueKeys.size !== val.variants.length) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["variants"],
        message: "Variant keys must be unique",
      });
    }
  });

export const PatchFeatureFlagSchema = z.object({
  expectedVersion: z.number().int().min(1),
  flagKey: z
    .string()
    .trim()
    .min(1)
    .max(120)
    .regex(/^[a-zA-Z0-9._:-]+$/)
    .optional(),
  assignedVariant: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(/^[a-zA-Z0-9._-]+$/)
    .optional(),
  killSwitchEnabled: z.boolean().optional(),
  rolloutPctBps: z.number().int().min(0).max(10_000).optional(),
  status: z.enum(["ACTIVE", "DEGRADED_ACTIVE", "KILL_SWITCHED", "REVIEWED"]).optional(),
});

export type CreateFeatureFlagInput = z.infer<typeof CreateFeatureFlagSchema>;
export type PatchFeatureFlagInput = z.infer<typeof PatchFeatureFlagSchema>;

export type FlagEvaluationReason =
  | "KILL_SWITCH"
  | "TENANT_ALLOWLIST"
  | "DEGRADED_FALLBACK"
  | "OUT_OF_ROLLOUT"
  | "WEIGHTED_BUCKET"
  | "FALLBACK_DEFAULT";

export interface FeatureFlagEvaluation {
  readonly flagKey: string;
  readonly subjectId: string;
  readonly tenantId: string;
  readonly ownerId: string;
  readonly contractRef: string;
  readonly bucketBps: number;
  readonly rolloutPctBps: number;
  readonly assignedVariant: string;
  readonly fallbackVariant: string;
  readonly reason: FlagEvaluationReason;
  readonly killSwitchEnabled: boolean;
  readonly allowlistMatched: boolean;
  readonly evaluationLatencyMs: number;
  readonly localSlaCompliant: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F25HandlerDeps {
  readonly repo?: FeatureStateRepository<
    ExperimentAssignmentRow,
    { readonly flagKey: string; readonly assignedVariant: string }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Deterministic SHA-256 sticky bucketing in basis points [0..9999]
 * derived strictly from `tenantId:flagKey:subjectId`.
 */
export function computeStickyBucketBps(
  tenantId: string,
  flagKey: string,
  subjectId: string,
): number {
  const digest = sha256Hex(`${tenantId}:${flagKey}:${subjectId}`);
  const head = Number.parseInt(digest.slice(0, 8), 16);
  return head % 10_000;
}

/**
 * Pure local SDK flag evaluator targeting < 2ms evaluation SLA.
 * Precedence: kill-switch > tenant allowlist > degraded fallback > rollout gate > weighted bucket.
 */
export function evaluateFeatureFlag(
  tenantId: string,
  input: CreateFeatureFlagInput,
  degraded: boolean,
): FeatureFlagEvaluation {
  const startedAt = performance.now();
  const bucketBps = computeStickyBucketBps(tenantId, input.flagKey, input.subjectId);
  const allowlistMatched = input.allowlistTenantIds.includes(tenantId);

  let assignedVariant = input.fallbackVariant;
  let reason: FlagEvaluationReason = "FALLBACK_DEFAULT";

  if (input.killSwitchEnabled) {
    assignedVariant = input.fallbackVariant;
    reason = "KILL_SWITCH";
  } else if (allowlistMatched) {
    assignedVariant = input.allowlistVariant ?? input.variants[0].key;
    reason = "TENANT_ALLOWLIST";
  } else if (degraded) {
    assignedVariant = input.fallbackVariant;
    reason = "DEGRADED_FALLBACK";
  } else if (bucketBps >= input.rolloutPctBps) {
    assignedVariant = input.fallbackVariant;
    reason = "OUT_OF_ROLLOUT";
  } else {
    const sortedVariants = [...input.variants].sort((a, b) => a.key.localeCompare(b.key));
    let cumulative = 0;
    for (const variant of sortedVariants) {
      cumulative += variant.weightBps;
      if (bucketBps < cumulative) {
        assignedVariant = variant.key;
        reason = "WEIGHTED_BUCKET";
        break;
      }
    }
  }

  const evaluationLatencyMs = Number((performance.now() - startedAt).toFixed(3));
  return {
    flagKey: input.flagKey,
    subjectId: input.subjectId,
    tenantId,
    ownerId: F25_OWNER_ID,
    contractRef: F25_CONTRACT_REF,
    bucketBps,
    rolloutPctBps: input.rolloutPctBps,
    assignedVariant,
    fallbackVariant: input.fallbackVariant,
    reason,
    killSwitchEnabled: input.killSwitchEnabled,
    allowlistMatched,
    evaluationLatencyMs,
    localSlaCompliant: evaluationLatencyMs < F25_LOCAL_EVAL_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F25HandlerDeps) {
  return deps?.repo ?? new PrismaExperimentAssignmentRepository();
}

function getLedger(deps?: F25HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F25HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: ExperimentAssignmentRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    flagKey: row.flagKey,
    assignedVariant: row.assignedVariant,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF25List(
  request: Request,
  deps?: F25HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F25_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F25_FEATURE_CODE,
      owner: F25_OWNER_ID,
      contractRef: F25_CONTRACT_REF,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF25Create(
  request: Request,
  deps?: F25HandlerDeps,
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
          message: "Tenant rate limit exceeded for feature flag evaluations",
          retryable: true,
          degraded_fallback_used: false,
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

  const parsed = CreateFeatureFlagSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid feature flag evaluation payload",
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
            message: "Deleted feature flag assignment cannot be resurrected",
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
      F25_EVENT_TYPE,
      F25_EVENT_SOURCE,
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

  const result = evaluateFeatureFlag(auth.principal.tenantId, parsed.data, degraded);
  const status = parsed.data.killSwitchEnabled
    ? "KILL_SWITCHED"
    : degraded
      ? "DEGRADED_ACTIVE"
      : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F25_GENESIS_CHECKSUM,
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
    flagKey: parsed.data.flagKey,
    assignedVariant: result.assignedVariant,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F25_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F25_EVENT_TYPE,
    F25_EVENT_SOURCE,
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

export async function handleF25Get(
  request: Request,
  id: string,
  deps?: F25HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Feature flag assignment not found" } },
      404,
    );
  }

  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF25Patch(
  request: Request,
  id: string,
  deps?: F25HandlerDeps,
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

  const parsed = PatchFeatureFlagSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid feature flag patch payload",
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
      { error: { code: "NOT_FOUND", message: "Feature flag assignment not found" } },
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

  const nextFlagKey = parsed.data.flagKey ?? existing.flagKey;
  const nextStatus =
    parsed.data.status ??
    (parsed.data.killSwitchEnabled === true ? "KILL_SWITCHED" : existing.status);
  const nextVariant = parsed.data.assignedVariant ?? existing.assignedVariant;
  const mergedPayload = {
    ...(existing.payloadJson as Record<string, unknown>),
    flagKey: nextFlagKey,
    ...(parsed.data.killSwitchEnabled !== undefined
      ? { killSwitchEnabled: parsed.data.killSwitchEnabled }
      : {}),
    ...(parsed.data.rolloutPctBps !== undefined
      ? { rolloutPctBps: parsed.data.rolloutPctBps }
      : {}),
  };
  const nextHash = computePayloadHash(mergedPayload);
  const nextChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    nextStatus,
    nextHash,
    deps?.hmacKey,
  );

  const updated = await repo.updateWithVersion({
    id: existing.id,
    tenantId: auth.principal.tenantId,
    expectedVersion: parsed.data.expectedVersion,
    status: nextStatus,
    payloadHash: nextHash,
    flagKey: nextFlagKey,
    assignedVariant: nextVariant,
    payloadJson: mergedPayload as unknown as Prisma.InputJsonValue,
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
    F25_EVENT_TYPE,
    F25_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF25Delete(
  request: Request,
  id: string,
  deps?: F25HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Feature flag assignment not found" } },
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

export async function handleF25Stream(
  request: Request,
  id: string,
  deps?: F25HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Feature flag assignment not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F25_EVENT_TYPE, F25_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

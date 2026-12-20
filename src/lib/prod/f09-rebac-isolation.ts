import "server-only";

import type { NextRequest } from "next/server";
import { z } from "zod";

import type { Prisma } from "@/generated/prisma/client";
import { authenticateAndAuthorize, type ProdAuthDeps } from "@/lib/auth/prod-guard";
import {
  buildCloudEvent,
  canonicalJson,
  computeChainedAuditChecksum,
  computePayloadHash,
  createSseResponse,
  jsonNoStore,
  measureLatencyMs,
  sha256Hex,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  PrismaUsageLedgerRepository,
  type FeatureStateRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  PrismaRebacIncidentRepository,
  type RebacIncidentRow,
} from "@/lib/prod/batch02-repositories";

export const F09_EVENT_TYPE = "com.vitatalent.r06.r22_authzed_rebac_tenant_isolation.v1";
export const F09_FEATURE_CODE = "R06-F09";
export const F09_CONTRACT_REF = "contracts.auth.rebac.grpc.v1";
export const F09_OWNERSHIP = "OWN-19";
const F09_SOURCE = "/api/v2/interview_help_2_0/r22-authzed-rebac-tenant-isolation";

const MAX_TRAVERSAL_DEPTH = 16;

const RelationshipTupleSchema = z.object({
  tenantId: z.string().min(1).max(80),
  objectType: z.string().min(1).max(60),
  objectId: z.string().min(1).max(120),
  relation: z.string().min(1).max(60),
  subjectType: z.string().min(1).max(60),
  subjectId: z.string().min(1).max(120),
  subjectRelation: z.string().min(1).max(60).optional(),
});

const PermissionCheckSchema = z.object({
  subjectType: z.string().min(1).max(60),
  subjectId: z.string().min(1).max(120),
  subjectTenantId: z.string().min(1).max(80).optional(),
  relation: z.string().min(1).max(60),
  objectType: z.string().min(1).max(60),
  objectId: z.string().min(1).max(120),
  objectTenantId: z.string().min(1).max(80).optional(),
});

const OutboxEventSchema = z.object({
  eventId: z.string().min(1).max(100),
  aggregateId: z.string().min(1).max(100),
  eventType: z.string().min(1).max(120),
  attempts: z.number().int().min(0).max(50).default(0),
  maxAttempts: z.number().int().min(1).max(50).default(5),
  lastError: z.string().max(240).optional(),
});

const SlaWindowSchema = z.object({
  totalRequests: z.number().int().min(0).max(10_000_000),
  failedRequests: z.number().int().min(0).max(10_000_000),
  p95LatencyMs: z.number().min(0).max(60_000).default(45),
  targetAvailabilityPct: z.number().min(90).max(100).default(99.95),
});

export const CreateRebacIsolationSchema = z.object({
  check: PermissionCheckSchema,
  tuples: z.array(RelationshipTupleSchema).max(500).default([]),
  outboxEvents: z.array(OutboxEventSchema).max(100).default([]),
  slaWindow: SlaWindowSchema.optional(),
  consistencyMode: z.enum(["minimize_latency", "at_least_as_fresh", "fully_consistent"]).default("at_least_as_fresh"),
  failureTimestampsMs: z.array(z.number().int().nonnegative()).max(50).default([]),
});

export const UpdateRebacIsolationSchema = z.object({
  expectedVersion: z.number().int().positive(),
  check: PermissionCheckSchema.optional(),
  tuples: z.array(RelationshipTupleSchema).max(500).optional(),
  outboxEvents: z.array(OutboxEventSchema).max(100).optional(),
  slaWindow: SlaWindowSchema.optional(),
  consistencyMode: z.enum(["minimize_latency", "at_least_as_fresh", "fully_consistent"]).optional(),
  failureTimestampsMs: z.array(z.number().int().nonnegative()).max(50).optional(),
});

export type RelationshipTuple = z.infer<typeof RelationshipTupleSchema>;
export type PermissionCheckInput = z.infer<typeof PermissionCheckSchema>;
export type OutboxEventInput = z.infer<typeof OutboxEventSchema>;
export type SlaWindowInput = z.infer<typeof SlaWindowSchema>;
export type CreateRebacIsolationInput = z.infer<typeof CreateRebacIsolationSchema>;
export type UpdateRebacIsolationInput = z.infer<typeof UpdateRebacIsolationSchema>;

export type RebacDecision = "ALLOW" | "DENY";

export interface RebacGraphEvaluation {
  readonly decision: RebacDecision;
  readonly reason: string;
  readonly zedToken: string;
  readonly matchedPath: readonly string[];
  readonly hopsEvaluated: number;
  readonly cyclesProtected: number;
  readonly crossTenantTuplesRejected: number;
  readonly crossTenantBoundaryViolation: boolean;
}

export interface CircuitBreakerTelemetry {
  readonly state: "CLOSED" | "OPEN";
  readonly recentFailuresInWindow: number;
  readonly threshold: number;
  readonly windowMs: number;
  readonly tripped: boolean;
}

export interface OutboxReplayItem {
  readonly eventId: string;
  readonly aggregateId: string;
  readonly eventType: string;
  readonly nextAttempt: number;
  readonly backoffMs: number;
}

export interface OutboxReplayPlan {
  readonly totalPending: number;
  readonly replayBatch: readonly OutboxReplayItem[];
  readonly deadLetterEventIds: readonly string[];
}

export interface AvailabilitySlaTelemetry {
  readonly targetAvailabilityPct: number;
  readonly observedAvailabilityPct: number;
  readonly errorBudgetConsumedPct: number;
  readonly burnRate: number;
  readonly p95LatencyMs: number;
  readonly slaCompliant: boolean;
}

export interface AdaptiveRateLimitTelemetry {
  readonly mode: "NOMINAL" | "THROTTLED_ADAPTIVE";
  readonly recommendedRps: number;
  readonly burstCapacity: number;
}

export interface RebacIsolationResult {
  readonly contract: string;
  readonly ownership: string;
  readonly tenantId: string;
  readonly consistencyMode: string;
  readonly decision: RebacDecision;
  readonly zedToken: string;
  readonly evaluation: RebacGraphEvaluation;
  readonly circuitBreaker: CircuitBreakerTelemetry;
  readonly adaptiveRateLimit: AdaptiveRateLimitTelemetry;
  readonly outboxReplayPlan: OutboxReplayPlan;
  readonly slaTelemetry: AvailabilitySlaTelemetry;
  readonly degradedFallbackUsed: boolean;
  readonly latencyMs: number;
}

export interface F09HandlerDeps {
  readonly repo?: FeatureStateRepository<
    RebacIncidentRow,
    { readonly decision: string; readonly zedToken: string }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: Partial<ProdAuthDeps>;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController();

function getDeps(overrides?: F09HandlerDeps) {
  return {
    repo: overrides?.repo ?? new PrismaRebacIncidentRepository(),
    usageLedger: overrides?.usageLedger ?? new PrismaUsageLedgerRepository(),
    authDeps: overrides?.authDeps,
    resilience: overrides?.resilience ?? defaultResilience,
    hmacKey: overrides?.hmacKey,
  };
}

function tupleSortKey(t: RelationshipTuple): string {
  return `${t.tenantId}|${t.objectType}:${t.objectId}#${t.relation}@${t.subjectType}:${t.subjectId}#${t.subjectRelation ?? ""}`;
}

export function computeZedToken(tenantId: string, tuples: readonly RelationshipTuple[]): string {
  const inTenantSorted = tuples
    .filter((t) => t.tenantId === tenantId)
    .map((t) => ({
      tenantId: t.tenantId,
      objectType: t.objectType,
      objectId: t.objectId,
      relation: t.relation,
      subjectType: t.subjectType,
      subjectId: t.subjectId,
      subjectRelation: t.subjectRelation ?? null,
    }))
    .sort((a, b) =>
      tupleSortKey({ ...a, subjectRelation: a.subjectRelation ?? undefined }).localeCompare(
        tupleSortKey({ ...b, subjectRelation: b.subjectRelation ?? undefined }),
      ),
    );
  const digest = sha256Hex(canonicalJson({ contract: F09_CONTRACT_REF, tenantId, tuples: inTenantSorted }));
  return `zt_v1_${digest.slice(0, 32)}`;
}

/**
 * Zanzibar / Authzed-style ReBAC relationship-tuple evaluator with:
 * - Direct tuple matching & transitive userset expansion (`subjectRelation`)
 * - Cycle protection via visited userset set
 * - Strict tenant isolation rejecting cross-tenant check targets and foreign-tenant tuples
 */
export function evaluateRebacGraph(
  tenantId: string,
  check: PermissionCheckInput,
  tuples: readonly RelationshipTuple[],
): RebacGraphEvaluation {
  const zedToken = computeZedToken(tenantId, tuples);
  const tenantTuples: RelationshipTuple[] = [];
  let crossTenantTuplesRejected = 0;

  for (const tuple of tuples) {
    if (tuple.tenantId !== tenantId) {
      crossTenantTuplesRejected += 1;
    } else {
      tenantTuples.push(tuple);
    }
  }

  if (
    (check.objectTenantId !== undefined && check.objectTenantId !== tenantId) ||
    (check.subjectTenantId !== undefined && check.subjectTenantId !== tenantId)
  ) {
    return {
      decision: "DENY",
      reason: "CROSS_TENANT_BOUNDARY_VIOLATION",
      zedToken,
      matchedPath: [],
      hopsEvaluated: 0,
      cyclesProtected: 0,
      crossTenantTuplesRejected,
      crossTenantBoundaryViolation: true,
    };
  }

  const visited = new Set<string>();
  let hopsEvaluated = 0;
  let cyclesProtected = 0;

  interface QueueNode {
    readonly objectType: string;
    readonly objectId: string;
    readonly relation: string;
    readonly path: readonly string[];
    readonly depth: number;
  }

  const startKey = `${check.objectType}:${check.objectId}#${check.relation}`;
  visited.add(startKey);

  const queue: QueueNode[] = [
    {
      objectType: check.objectType,
      objectId: check.objectId,
      relation: check.relation,
      path: [startKey],
      depth: 0,
    },
  ];

  while (queue.length > 0) {
    const current = queue.shift()!;
    if (current.depth > MAX_TRAVERSAL_DEPTH) continue;

    const matchingTuples = tenantTuples.filter(
      (t) =>
        t.objectType === current.objectType &&
        t.objectId === current.objectId &&
        t.relation === current.relation,
    );

    for (const tuple of matchingTuples) {
      hopsEvaluated += 1;

      if (
        !tuple.subjectRelation &&
        tuple.subjectType === check.subjectType &&
        tuple.subjectId === check.subjectId
      ) {
        const leaf = `${tuple.subjectType}:${tuple.subjectId}`;
        return {
          decision: "ALLOW",
          reason: current.depth === 0 ? "DIRECT_TUPLE_GRANT" : "TRANSITIVE_USERSET_GRANT",
          zedToken,
          matchedPath: [...current.path, leaf],
          hopsEvaluated,
          cyclesProtected,
          crossTenantTuplesRejected,
          crossTenantBoundaryViolation: false,
        };
      }

      if (tuple.subjectRelation) {
        const nextKey = `${tuple.subjectType}:${tuple.subjectId}#${tuple.subjectRelation}`;
        if (visited.has(nextKey)) {
          cyclesProtected += 1;
          continue;
        }
        visited.add(nextKey);
        queue.push({
          objectType: tuple.subjectType,
          objectId: tuple.subjectId,
          relation: tuple.subjectRelation,
          path: [...current.path, nextKey],
          depth: current.depth + 1,
        });
      }
    }
  }

  return {
    decision: "DENY",
    reason: crossTenantTuplesRejected > 0 ? "NO_IN_TENANT_PATH_CROSS_TENANT_BLOCKED" : "NO_MATCHING_TUPLE_PATH",
    zedToken,
    matchedPath: [],
    hopsEvaluated,
    cyclesProtected,
    crossTenantTuplesRejected,
    crossTenantBoundaryViolation: crossTenantTuplesRejected > 0,
  };
}

export function evaluateCircuitBreakerWindow(
  failureTimestampsMs: readonly number[],
  nowMs = Date.now(),
  maxFailures = 5,
  windowMs = 30_000,
): CircuitBreakerTelemetry {
  const recent = failureTimestampsMs.filter((ts) => ts <= nowMs && nowMs - ts <= windowMs);
  const tripped = recent.length >= maxFailures;
  return {
    state: tripped ? "OPEN" : "CLOSED",
    recentFailuresInWindow: recent.length,
    threshold: maxFailures,
    windowMs,
    tripped,
  };
}

export function planOutboxReplay(
  events: readonly OutboxEventInput[],
  maxBatchSize = 25,
): OutboxReplayPlan {
  const replayBatch: OutboxReplayItem[] = [];
  const deadLetterEventIds: string[] = [];

  const sorted = [...events].sort((a, b) => a.eventId.localeCompare(b.eventId));
  for (const evt of sorted) {
    if (evt.attempts >= evt.maxAttempts) {
      deadLetterEventIds.push(evt.eventId);
    } else if (replayBatch.length < maxBatchSize) {
      const nextAttempt = evt.attempts + 1;
      const backoffMs = Math.min(30_000, 250 * 2 ** evt.attempts);
      replayBatch.push({
        eventId: evt.eventId,
        aggregateId: evt.aggregateId,
        eventType: evt.eventType,
        nextAttempt,
        backoffMs,
      });
    }
  }

  return {
    totalPending: events.length,
    replayBatch,
    deadLetterEventIds,
  };
}

export function computeAvailabilitySla(window?: SlaWindowInput): AvailabilitySlaTelemetry {
  const targetAvailabilityPct = window?.targetAvailabilityPct ?? 99.95;
  const totalRequests = window?.totalRequests ?? 10_000;
  const failedRequests = Math.min(totalRequests, window?.failedRequests ?? 0);
  const p95LatencyMs = window?.p95LatencyMs ?? 18;

  const observedAvailabilityPct =
    totalRequests > 0
      ? Math.round(((totalRequests - failedRequests) / totalRequests) * 1_000_000) / 10_000
      : 100;

  const allowedErrorRate = Math.max(0.000001, (100 - targetAvailabilityPct) / 100);
  const observedErrorRate = totalRequests > 0 ? failedRequests / totalRequests : 0;
  const burnRate = Math.round((observedErrorRate / allowedErrorRate) * 100) / 100;
  const errorBudgetConsumedPct = Math.min(100, Math.round(burnRate * 100 * 100) / 100);

  return {
    targetAvailabilityPct,
    observedAvailabilityPct,
    errorBudgetConsumedPct,
    burnRate,
    p95LatencyMs,
    slaCompliant: observedAvailabilityPct >= targetAvailabilityPct,
  };
}

export function runRebacIsolationEvaluation(
  tenantId: string,
  input: CreateRebacIsolationInput,
  degraded: boolean,
  nowMs = Date.now(),
): RebacIsolationResult {
  const start = performance.now();
  const circuitBreaker = evaluateCircuitBreakerWindow(input.failureTimestampsMs, nowMs);
  const outboxReplayPlan = planOutboxReplay(input.outboxEvents);
  const slaTelemetry = computeAvailabilitySla(input.slaWindow);
  const effectiveDegraded = degraded || circuitBreaker.tripped;

  const adaptiveRateLimit: AdaptiveRateLimitTelemetry =
    effectiveDegraded || !slaTelemetry.slaCompliant
      ? { mode: "THROTTLED_ADAPTIVE", recommendedRps: 15, burstCapacity: 20 }
      : { mode: "NOMINAL", recommendedRps: 120, burstCapacity: 240 };

  if (effectiveDegraded) {
    const zedToken = computeZedToken(tenantId, input.tuples);
    const evaluation: RebacGraphEvaluation = {
      decision: "DENY",
      reason: "DEGRADED_FAIL_CLOSED_FALLBACK",
      zedToken,
      matchedPath: [],
      hopsEvaluated: 0,
      cyclesProtected: 0,
      crossTenantTuplesRejected: input.tuples.filter((t) => t.tenantId !== tenantId).length,
      crossTenantBoundaryViolation: false,
    };

    return {
      contract: F09_CONTRACT_REF,
      ownership: F09_OWNERSHIP,
      tenantId,
      consistencyMode: input.consistencyMode,
      decision: "DENY",
      zedToken,
      evaluation,
      circuitBreaker,
      adaptiveRateLimit,
      outboxReplayPlan,
      slaTelemetry,
      degradedFallbackUsed: true,
      latencyMs: measureLatencyMs(start),
    };
  }

  const evaluation = evaluateRebacGraph(tenantId, input.check, input.tuples);
  return {
    contract: F09_CONTRACT_REF,
    ownership: F09_OWNERSHIP,
    tenantId,
    consistencyMode: input.consistencyMode,
    decision: evaluation.decision,
    zedToken: evaluation.zedToken,
    evaluation,
    circuitBreaker,
    adaptiveRateLimit,
    outboxReplayPlan,
    slaTelemetry,
    degradedFallbackUsed: false,
    latencyMs: measureLatencyMs(start),
  };
}

export async function handleF09List(request: NextRequest, overrides?: F09HandlerDeps) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const limitParam = Number(request.nextUrl.searchParams.get("limit") ?? "50");
  const limit = Number.isFinite(limitParam) ? limitParam : 50;
  const rows = await deps.repo.list(auth.principal.tenantId, limit);
  const usageTotal = await deps.usageLedger.sumUsage(auth.principal.tenantId, F09_FEATURE_CODE);
  return jsonNoStore({
    feature: F09_FEATURE_CODE,
    contract: F09_CONTRACT_REF,
    ownership: F09_OWNERSHIP,
    tenantId: auth.principal.tenantId,
    degraded: deps.resilience.isDegraded(auth.principal.tenantId),
    usageUnitsTotal: usageTotal,
    items: rows,
  });
}

export async function handleF09Create(request: NextRequest, overrides?: F09HandlerDeps) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  if (!deps.resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore(
      { error: { code: "RATE_LIMITED", message: "Per-tenant rate limit exceeded." } },
      429,
    );
  }

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = CreateRebacIsolationSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const idempotencyKey =
    request.headers.get("idempotency-key")?.trim() ||
    `auto-${computePayloadHash(parsed.data).slice(0, 24)}`;
  const payloadHash = computePayloadHash(parsed.data);

  const existing = await deps.repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        {
          error: {
            code: "RESOURCE_DELETED",
            message: "ReBAC evaluation for this Idempotency-Key was deleted and cannot be resurrected.",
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
            message: "Idempotency-Key already used with a different payload.",
          },
        },
        409,
      );
    }
    return jsonNoStore(
      {
        feature: F09_FEATURE_CODE,
        replayed: true,
        record: existing,
        event: buildCloudEvent(F09_EVENT_TYPE, F09_SOURCE, existing.id, existing.resultJson),
      },
      200,
      { "x-idempotency-replayed": "true" },
    );
  }

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const result = runRebacIsolationEvaluation(auth.principal.tenantId, parsed.data, degraded);
  const status = result.degradedFallbackUsed
    ? "DEGRADED_DENIED"
    : result.decision === "ALLOW"
      ? "ALLOWED"
      : "DENIED";

  const auditChecksum = computeChainedAuditChecksum(
    "GENESIS",
    auth.principal.tenantId,
    status,
    payloadHash,
    deps.hmacKey,
  );

  const created = await deps.repo.create({
    tenantId: auth.principal.tenantId,
    actorId: auth.principal.actorId,
    idempotencyKey,
    payloadHash,
    status,
    decision: result.decision,
    zedToken: result.zedToken,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: result.degradedFallbackUsed,
  });

  await deps.usageLedger.recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F09_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, parsed.data.tuples.length),
  });

  return jsonNoStore(
    {
      feature: F09_FEATURE_CODE,
      contract: F09_CONTRACT_REF,
      ownership: F09_OWNERSHIP,
      replayed: false,
      record: created,
      event: buildCloudEvent(F09_EVENT_TYPE, F09_SOURCE, created.id, result),
    },
    201,
  );
}

export async function handleF09Get(
  request: NextRequest,
  id: string,
  overrides?: F09HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await deps.repo.findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "ReBAC isolation evaluation not found." } },
      404,
    );
  }
  return jsonNoStore({ feature: F09_FEATURE_CODE, record: row });
}

export async function handleF09Patch(
  request: NextRequest,
  id: string,
  overrides?: F09HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  let rawBody: unknown;
  try {
    rawBody = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = UpdateRebacIsolationSchema.safeParse(rawBody);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", details: parsed.error.flatten() } },
      400,
    );
  }

  const existing = await deps.repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "ReBAC isolation evaluation not found." } },
      404,
    );
  }

  const prevPayload = existing.payloadJson as CreateRebacIsolationInput;
  const merged: CreateRebacIsolationInput = {
    check: parsed.data.check ?? prevPayload.check,
    tuples: parsed.data.tuples ?? prevPayload.tuples,
    outboxEvents: parsed.data.outboxEvents ?? prevPayload.outboxEvents,
    slaWindow: parsed.data.slaWindow ?? prevPayload.slaWindow,
    consistencyMode: parsed.data.consistencyMode ?? prevPayload.consistencyMode,
    failureTimestampsMs: parsed.data.failureTimestampsMs ?? prevPayload.failureTimestampsMs,
  };

  const degraded = deps.resilience.isDegraded(auth.principal.tenantId);
  const result = runRebacIsolationEvaluation(auth.principal.tenantId, merged, degraded);
  const payloadHash = computePayloadHash(merged);
  const status = result.degradedFallbackUsed
    ? "DEGRADED_DENIED"
    : result.decision === "ALLOW"
      ? "ALLOWED"
      : "DENIED";

  const auditChecksum = computeChainedAuditChecksum(
    existing.auditChecksum,
    auth.principal.tenantId,
    status,
    payloadHash,
    deps.hmacKey,
  );

  const updated = await deps.repo.updateWithVersion({
    tenantId: auth.principal.tenantId,
    id,
    expectedVersion: parsed.data.expectedVersion,
    status,
    decision: result.decision,
    zedToken: result.zedToken,
    payloadHash,
    payloadJson: merged as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: result.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: "Optimistic lock failed: expectedVersion does not match current version.",
        },
      },
      409,
    );
  }

  return jsonNoStore({
    feature: F09_FEATURE_CODE,
    record: updated,
    event: buildCloudEvent(F09_EVENT_TYPE, F09_SOURCE, updated.id, result),
  });
}

export async function handleF09Delete(
  request: NextRequest,
  id: string,
  overrides?: F09HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "member"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await deps.repo.softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "ReBAC isolation evaluation not found or already deleted." } },
      404,
    );
  }

  return jsonNoStore({
    feature: F09_FEATURE_CODE,
    deleted: true,
    id,
    usageRefunded: false,
  });
}

export async function handleF09Stream(
  request: NextRequest,
  id: string,
  overrides?: F09HandlerDeps,
) {
  const deps = getDeps(overrides);
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: ["owner", "admin", "coach", "member", "viewer"],
    deps: deps.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await deps.repo.findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "ReBAC isolation evaluation not found." } },
      404,
    );
  }

  const events = [
    buildCloudEvent(F09_EVENT_TYPE, F09_SOURCE, row.id, {
      stage: "CHECKPOINT_VERIFIED",
      version: row.version,
      decision: row.decision,
      zedToken: row.zedToken,
      auditChecksum: row.auditChecksum,
    }),
    buildCloudEvent(F09_EVENT_TYPE, F09_SOURCE, row.id, {
      stage: row.status,
      result: row.resultJson,
    }),
  ];
  return createSseResponse(events);
}

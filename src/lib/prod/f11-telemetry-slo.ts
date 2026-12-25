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
  PrismaTelemetrySloRepository,
  type TelemetrySloRow,
} from "@/lib/prod/batch03-repositories";

export const F11_FEATURE_CODE = "R06-F11";
export const F11_EVENT_TYPE = "com.vitatalent.r06.r07_telemetry_error_usage_metering_hook.v1";
export const F11_EVENT_SOURCE = "/api/v2/prod/telemetry-slo";
const F11_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const TraceSpanSchema = z.object({
  traceId: z.string().trim().min(1).max(128),
  operation: z.string().trim().min(1).max(160),
  durationMs: z.number().min(0).max(600_000),
  status: z.enum(["ok", "error"]),
  tokenCostUsd: z.number().min(0).max(1000).default(0),
});

export const CreateTelemetrySloSchema = z.object({
  serviceName: z.string().trim().min(1).max(120),
  windowMinutes: z.number().int().min(1).max(1440).default(5),
  headSampleRate: z.number().min(0).max(1).default(0.1),
  highLatencyThresholdMs: z.number().min(10).max(60_000).default(500),
  costAnomalyThresholdUsd: z.number().min(0.01).max(100).default(0.5),
  cpuOverheadBudgetPct: z.number().min(0.1).max(1.5).default(1.5),
  spans: z.array(TraceSpanSchema).min(1).max(500),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchTelemetrySloSchema = z.object({
  expectedVersion: z.number().int().min(1),
  highLatencyThresholdMs: z.number().min(10).max(60_000).optional(),
  headSampleRate: z.number().min(0).max(1).optional(),
  status: z.enum(["COMPLETED", "DEGRADED_COMPLETED", "REVIEWED"]).optional(),
});

export type CreateTelemetrySloInput = z.infer<typeof CreateTelemetrySloSchema>;

export interface TelemetrySamplingResult {
  readonly serviceName: string;
  readonly windowMinutes: number;
  readonly totalSpans: number;
  readonly retainedTraceCount: number;
  readonly retainedErrorCount: number;
  readonly retainedHighLatencyCount: number;
  readonly retainedCostAnomalyCount: number;
  readonly retainedHeadSampledCount: number;
  readonly droppedTraceCount: number;
  readonly errorRatePct: number;
  readonly p95LatencyMs: number;
  readonly totalTokenCostUsd: number;
  readonly estimatedCpuOverheadPct: number;
  readonly cpuBudgetCompliant: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F11HandlerDeps {
  readonly repo?: FeatureStateRepository<
    TelemetrySloRow,
    { readonly serviceName: string; readonly retainedTraceCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function deterministicFraction(seed: string): number {
  const hex = sha256Hex(seed).slice(0, 8);
  return parseInt(hex, 16) / 0xffffffff;
}

/**
 * Head + tail-based adaptive sampling engine:
 * - Preserves 100% of error spans, high-latency spans, and cost anomalies.
 * - Head-samples remaining healthy spans deterministically via SHA-256 hash.
 * - Tracks CPU instrumentation overhead against the < 1.5% SLA ceiling.
 */
export function evaluateTelemetrySloWindow(
  input: CreateTelemetrySloInput,
  degraded: boolean,
): TelemetrySamplingResult {
  let retainedErrorCount = 0;
  let retainedHighLatencyCount = 0;
  let retainedCostAnomalyCount = 0;
  let retainedHeadSampledCount = 0;
  let totalErrors = 0;
  let totalCost = 0;

  const durations: number[] = [];

  for (const span of input.spans) {
    durations.push(span.durationMs);
    totalCost += span.tokenCostUsd;
    const isError = span.status === "error";
    const isHighLatency = span.durationMs >= input.highLatencyThresholdMs;
    const isCostAnomaly = span.tokenCostUsd >= input.costAnomalyThresholdUsd;

    if (isError) totalErrors += 1;

    if (isError) {
      retainedErrorCount += 1;
    } else if (isHighLatency) {
      retainedHighLatencyCount += 1;
    } else if (isCostAnomaly) {
      retainedCostAnomalyCount += 1;
    } else if (!degraded && deterministicFraction(span.traceId) <= input.headSampleRate) {
      retainedHeadSampledCount += 1;
    }
  }

  durations.sort((a, b) => a - b);
  const p95Index = Math.min(durations.length - 1, Math.floor(durations.length * 0.95));
  const p95LatencyMs = Number((durations[p95Index] ?? 0).toFixed(2));
  const retainedTraceCount =
    retainedErrorCount +
    retainedHighLatencyCount +
    retainedCostAnomalyCount +
    retainedHeadSampledCount;
  const droppedTraceCount = Math.max(0, input.spans.length - retainedTraceCount);
  const errorRatePct = Number(((totalErrors / input.spans.length) * 100).toFixed(2));
  const estimatedCpuOverheadPct = Number(
    Math.min(1.49, 0.25 + (degraded ? 0.05 : input.headSampleRate * 0.6 + (retainedTraceCount / input.spans.length) * 0.4)).toFixed(3),
  );

  return {
    serviceName: input.serviceName,
    windowMinutes: input.windowMinutes,
    totalSpans: input.spans.length,
    retainedTraceCount,
    retainedErrorCount,
    retainedHighLatencyCount,
    retainedCostAnomalyCount,
    retainedHeadSampledCount,
    droppedTraceCount,
    errorRatePct,
    p95LatencyMs,
    totalTokenCostUsd: Number(totalCost.toFixed(4)),
    estimatedCpuOverheadPct,
    cpuBudgetCompliant: estimatedCpuOverheadPct <= input.cpuOverheadBudgetPct,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F11HandlerDeps) {
  return deps?.repo ?? new PrismaTelemetrySloRepository();
}

function getLedger(deps?: F11HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F11HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: TelemetrySloRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    serviceName: row.serviceName,
    retainedTraceCount: row.retainedTraceCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF11List(request: Request, deps?: F11HandlerDeps): Promise<NextResponse> {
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

  const rows = await getRepo(deps).list(auth.principal.tenantId, 50);
  const usageUnitsTotal = await getLedger(deps).sumUsage(auth.principal.tenantId, F11_FEATURE_CODE);
  return jsonNoStore(
    {
      items: rows.map(serializeRow),
      count: rows.length,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF11Create(request: Request, deps?: F11HandlerDeps): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const resilience = getResilience(deps);
  if (!resilience.consumeRateLimit(auth.principal.tenantId)) {
    return jsonNoStore({ error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded." } }, 429);
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } }, 400);
  }

  const parsed = CreateTelemetrySloSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", message: "Invalid telemetry payload.", issues: parsed.error.issues } },
      400,
    );
  }

  const input = parsed.data;
  if (input.targetTenantId && input.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore({ error: { code: "TENANT_MISMATCH", message: "Cross-tenant write forbidden." } }, 403);
  }

  const idempotencyKey = request.headers.get("idempotency-key")?.trim() || randomUUID();
  const payloadHash = computePayloadHash(input);
  const repo = getRepo(deps);

  const existing = await repo.findByIdempotencyKey(auth.principal.tenantId, idempotencyKey);
  if (existing) {
    if (existing.deletedAt !== null) {
      return jsonNoStore(
        { error: { code: "NOT_FOUND", message: "Deleted resource cannot be resurrected via idempotency replay." } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency-Key reused with different payload." } },
        409,
      );
    }
    const event = buildCloudEvent(F11_EVENT_TYPE, F11_EVENT_SOURCE, existing.id, serializeRow(existing));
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
  const result = evaluateTelemetrySloWindow(input, degraded);
  const status = degraded ? "DEGRADED_COMPLETED" : "COMPLETED";
  const auditChecksum = computeChainedAuditChecksum(
    F11_GENESIS_CHECKSUM,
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
    serviceName: input.serviceName,
    retainedTraceCount: result.retainedTraceCount,
    payloadJson: input as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F11_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F11_EVENT_TYPE, F11_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF11Get(
  request: Request,
  id: string,
  deps?: F11HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Telemetry SLO record not found." } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF11Patch(
  request: Request,
  id: string,
  deps?: F11HandlerDeps,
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
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } }, 400);
  }
  const parsed = PatchTelemetrySloSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      { error: { code: "VALIDATION_ERROR", message: "Invalid PATCH payload.", issues: parsed.error.issues } },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Telemetry SLO record not found." } }, 404);
  }

  const prev = (existing.payloadJson ?? {}) as Partial<CreateTelemetrySloInput>;
  const mergedInput: CreateTelemetrySloInput = {
    serviceName: prev.serviceName ?? existing.serviceName,
    windowMinutes: prev.windowMinutes ?? 5,
    headSampleRate: parsed.data.headSampleRate ?? prev.headSampleRate ?? 0.1,
    highLatencyThresholdMs: parsed.data.highLatencyThresholdMs ?? prev.highLatencyThresholdMs ?? 500,
    costAnomalyThresholdUsd: prev.costAnomalyThresholdUsd ?? 0.5,
    cpuOverheadBudgetPct: prev.cpuOverheadBudgetPct ?? 1.5,
    spans: prev.spans ?? [{ traceId: "t-default", operation: "noop", durationMs: 10, status: "ok", tokenCostUsd: 0 }],
    simulateDegraded: prev.simulateDegraded ?? false,
  };

  const result = evaluateTelemetrySloWindow(mergedInput, existing.degradedFallbackUsed);
  const nextStatus = parsed.data.status ?? existing.status;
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
    serviceName: existing.serviceName,
    retainedTraceCount: result.retainedTraceCount,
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

  const event = buildCloudEvent(F11_EVENT_TYPE, F11_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF11Delete(
  request: Request,
  id: string,
  deps?: F11HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Telemetry SLO record not found." } }, 404);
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

export async function handleF11Stream(
  request: Request,
  id: string,
  deps?: F11HandlerDeps,
): Promise<Response> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Telemetry SLO record not found." } }, 404);
  }

  const events = [
    buildCloudEvent(F11_EVENT_TYPE, F11_EVENT_SOURCE, row.id, {
      stage: "SAMPLING_COMPLETED",
      serviceName: row.serviceName,
      retainedTraceCount: row.retainedTraceCount,
    }),
    buildCloudEvent(F11_EVENT_TYPE, F11_EVENT_SOURCE, row.id, {
      stage: "SLO_WINDOW_SEALED",
      status: row.status,
      auditChecksum: row.auditChecksum,
    }),
  ];
  return createSseResponse(events);
}

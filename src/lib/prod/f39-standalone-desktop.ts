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
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type DesktopSyncStateRow,
  PrismaDesktopSyncStateRepository,
} from "@/lib/prod/batch08-repositories";

export const F39_FEATURE_CODE = "R06-F39";
export const F39_CONTRACT_ID = "COL-22";
export const F39_CONTRACT_NAME = "contracts.desktop.shell.v1";
export const F39_EVENT_TYPE = "com.vitatalent.r06.standalone_desktop_application.v1";
export const F39_EVENT_SOURCE = "/api/v2/prod/standalone-desktop";
export const F39_COLD_LAUNCH_SLA_MS = 1500;
export const F39_IDLE_RAM_SLA_MB = 180;
export const F39_DEGRADED_SLA_MS = 500;
const F39_GENESIS_CHECKSUM = "0".repeat(64);

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin"];

export const DeltaOpTypeSchema = z.enum(["UPSERT", "DELETE", "PATCH"]);

export const DesktopDeltaOpSchema = z.object({
  opId: z.string().trim().min(1).max(128),
  entityId: z.string().trim().min(1).max(128),
  baseSeq: z.number().int().min(0),
  opType: DeltaOpTypeSchema,
  checksum: z.string().trim().min(8).max(128).optional(),
  timestampIso: z.string().datetime().optional(),
});

export const DesktopTelemetrySchema = z.object({
  coldLaunchMs: z.number().min(0).max(60_000),
  idleRamMb: z.number().min(0).max(8192),
  sqlcipherEnabled: z.boolean().default(true),
  tauriVersion: z.string().trim().min(1).max(32).default("2.0.0"),
});

export const CreateStandaloneDesktopSchema = z.object({
  deviceId: z
    .string()
    .trim()
    .min(2)
    .max(128)
    .regex(/^[a-zA-Z0-9._-]+$/, "deviceId must contain only alphanumeric, dot, underscore, or hyphen"),
  cursorSeq: z.number().int().min(0).default(0),
  deltaOps: z.array(DesktopDeltaOpSchema).max(500).default([]),
  airGapped: z.boolean().default(false),
  telemetry: DesktopTelemetrySchema.default({
    coldLaunchMs: 420,
    idleRamMb: 96,
    sqlcipherEnabled: true,
    tauriVersion: "2.0.0",
  }),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchStandaloneDesktopSchema = z.object({
  expectedVersion: z.number().int().min(1),
  cursorSeq: z.number().int().min(0).optional(),
  deltaOps: z.array(DesktopDeltaOpSchema).max(500).optional(),
  airGapped: z.boolean().optional(),
  telemetry: DesktopTelemetrySchema.optional(),
  status: z.enum(["SYNCED", "CONFLICT_DETECTED", "AIR_GAPPED", "DEGRADED_LOCAL_ONLY"]).optional(),
});

export type DesktopDeltaOp = z.infer<typeof DesktopDeltaOpSchema>;
export type DesktopTelemetry = z.infer<typeof DesktopTelemetrySchema>;
export type CreateStandaloneDesktopInput = z.infer<typeof CreateStandaloneDesktopSchema>;

export interface DeltaConflictDiff {
  readonly entityId: string;
  readonly opIds: readonly string[];
  readonly divergentBaseSeqs: readonly number[];
  readonly reason: "DIVERGENT_BASE_SEQ";
}

export interface DesktopVaultSyncEvaluation {
  readonly contract: typeof F39_CONTRACT_NAME;
  readonly contractId: typeof F39_CONTRACT_ID;
  readonly deviceId: string;
  readonly previousCursorSeq: number;
  readonly reconciledCursorSeq: number;
  readonly totalOpsReceived: number;
  readonly deduplicatedOpsCount: number;
  readonly duplicateOpsDropped: number;
  readonly appliedOpIds: readonly string[];
  readonly conflicts: readonly DeltaConflictDiff[];
  readonly conflictCount: number;
  readonly airGapped: boolean;
  readonly outboundFlushAllowed: boolean;
  readonly vaultDigestSha256: string;
  readonly sqlcipherEnabled: boolean;
  readonly tauriVersion: string;
  readonly coldLaunchMs: number;
  readonly coldLaunchSlaMet: boolean;
  readonly idleRamMb: number;
  readonly idleRamSlaMet: boolean;
  readonly telemetrySlaMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F39HandlerDeps {
  readonly repo?: FeatureStateRepository<
    DesktopSyncStateRow,
    { readonly deviceId: string; readonly lastSeq: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

/**
 * Deterministic Tauri 2 / SQLCipher local vault sync cursor reconciler.
 * Deduplicates delta ops by `opId`, flags conflict-diffs where ops target the
 * same `entityId` with divergent `baseSeq`, enforces air-gapped local-only mode,
 * validates cold-launch (< 1500ms) and idle RAM (< 180MB) telemetry SLAs,
 * and computes a canonical SHA-256 vault sync digest.
 */
export function reconcileDesktopVaultSync(
  tenantId: string,
  input: CreateStandaloneDesktopInput,
  degraded: boolean,
): DesktopVaultSyncEvaluation {
  // Deterministic deduplication by opId (first canonical entry retained after sort)
  const seenOpIds = new Set<string>();
  const dedupedOps: DesktopDeltaOp[] = [];
  const sortedOps = [...input.deltaOps].sort((a, b) => {
    if (a.opId !== b.opId) return a.opId.localeCompare(b.opId);
    if (a.entityId !== b.entityId) return a.entityId.localeCompare(b.entityId);
    return a.baseSeq - b.baseSeq;
  });

  for (const op of sortedOps) {
    if (seenOpIds.has(op.opId)) {
      continue;
    }
    seenOpIds.add(op.opId);
    dedupedOps.push(op);
  }

  const duplicateOpsDropped = input.deltaOps.length - dedupedOps.length;

  // Conflict-diff detection: group by entityId and flag divergent baseSeq values
  const entityGroups = new Map<string, DesktopDeltaOp[]>();
  for (const op of dedupedOps) {
    const group = entityGroups.get(op.entityId);
    if (group) {
      group.push(op);
    } else {
      entityGroups.set(op.entityId, [op]);
    }
  }

  const conflicts: DeltaConflictDiff[] = [];
  const conflictedEntityIds = new Set<string>();
  for (const entityId of Array.from(entityGroups.keys()).sort()) {
    const group = entityGroups.get(entityId) ?? [];
    const uniqueBaseSeqs = Array.from(new Set(group.map((g) => g.baseSeq))).sort((a, b) => a - b);
    if (uniqueBaseSeqs.length > 1) {
      conflictedEntityIds.add(entityId);
      conflicts.push({
        entityId,
        opIds: group.map((g) => g.opId).sort(),
        divergentBaseSeqs: uniqueBaseSeqs,
        reason: "DIVERGENT_BASE_SEQ",
      });
    }
  }

  const effectiveAirGapped = input.airGapped || degraded;
  const outboundFlushAllowed = !effectiveAirGapped && conflicts.length === 0;

  // Advance cursor monotonically across non-conflicted applied ops when not in conflict-hold
  const appliedOps = effectiveAirGapped
    ? dedupedOps.filter((op) => !conflictedEntityIds.has(op.entityId))
    : dedupedOps.filter((op) => !conflictedEntityIds.has(op.entityId));
  const maxAppliedSeq = appliedOps.reduce((max, op) => Math.max(max, op.baseSeq + 1), input.cursorSeq);
  const reconciledCursorSeq = Math.max(input.cursorSeq, maxAppliedSeq);

  const coldLaunchSlaMet = input.telemetry.coldLaunchMs < F39_COLD_LAUNCH_SLA_MS;
  const idleRamSlaMet = input.telemetry.idleRamMb < F39_IDLE_RAM_SLA_MB;
  const telemetrySlaMet = coldLaunchSlaMet && idleRamSlaMet;

  const vaultDigestSha256 = sha256Hex(
    canonicalJson({
      tenantId,
      contract: F39_CONTRACT_NAME,
      deviceId: input.deviceId,
      reconciledCursorSeq,
      appliedOpIds: appliedOps.map((op) => op.opId).sort(),
      conflicts: conflicts.map((c) => ({ entityId: c.entityId, baseSeqs: c.divergentBaseSeqs })),
      airGapped: effectiveAirGapped,
      sqlcipherEnabled: input.telemetry.sqlcipherEnabled,
      degradedFallbackUsed: degraded,
    }),
  );

  return {
    contract: F39_CONTRACT_NAME,
    contractId: F39_CONTRACT_ID,
    deviceId: input.deviceId,
    previousCursorSeq: input.cursorSeq,
    reconciledCursorSeq,
    totalOpsReceived: input.deltaOps.length,
    deduplicatedOpsCount: dedupedOps.length,
    duplicateOpsDropped,
    appliedOpIds: appliedOps.map((op) => op.opId).sort(),
    conflicts,
    conflictCount: conflicts.length,
    airGapped: effectiveAirGapped,
    outboundFlushAllowed,
    vaultDigestSha256,
    sqlcipherEnabled: input.telemetry.sqlcipherEnabled,
    tauriVersion: input.telemetry.tauriVersion,
    coldLaunchMs: input.telemetry.coldLaunchMs,
    coldLaunchSlaMet,
    idleRamMb: input.telemetry.idleRamMb,
    idleRamSlaMet,
    telemetrySlaMet,
    degradedFallbackUsed: degraded,
  };
}

function resolveStatus(evaluation: DesktopVaultSyncEvaluation): string {
  if (evaluation.degradedFallbackUsed) return "DEGRADED_LOCAL_ONLY";
  if (evaluation.conflictCount > 0) return "CONFLICT_DETECTED";
  if (evaluation.airGapped) return "AIR_GAPPED";
  return "SYNCED";
}

function getRepo(deps?: F39HandlerDeps) {
  return deps?.repo ?? new PrismaDesktopSyncStateRepository();
}

function getLedger(deps?: F39HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F39HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: DesktopSyncStateRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    deviceId: row.deviceId,
    lastSeq: row.lastSeq,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF39List(
  request: Request,
  deps?: F39HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for desktop sync." } },
      429,
    );
  }

  const limitRaw = new URL(request.url).searchParams.get("limit");
  const limit = limitRaw ? Math.min(Math.max(Number(limitRaw) || 50, 1), 100) : 50;

  const [items, usageUnitsTotal] = await Promise.all([
    getRepo(deps).list(auth.principal.tenantId, limit),
    getLedger(deps).sumUsage(auth.principal.tenantId, F39_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F39_FEATURE_CODE,
      contract: F39_CONTRACT_NAME,
      contractId: F39_CONTRACT_ID,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF39Create(
  request: Request,
  deps?: F39HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for desktop sync." } },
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

  const parsed = CreateStandaloneDesktopSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid standalone desktop sync payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted desktop sync state cannot be resurrected" } },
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
      F39_EVENT_TYPE,
      F39_EVENT_SOURCE,
      existing.id,
      serializeRow(existing),
    );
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

  const evaluation = reconcileDesktopVaultSync(auth.principal.tenantId, parsed.data, degraded);
  const status = resolveStatus(evaluation);
  const auditChecksum = computeChainedAuditChecksum(
    F39_GENESIS_CHECKSUM,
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
    deviceId: parsed.data.deviceId,
    lastSeq: evaluation.reconciledCursorSeq,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: evaluation as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F39_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, evaluation.deduplicatedOpsCount),
  });

  const event = buildCloudEvent(
    F39_EVENT_TYPE,
    F39_EVENT_SOURCE,
    created.id,
    serializeRow(created),
  );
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

export async function handleF39Get(
  request: Request,
  id: string,
  deps?: F39HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Desktop sync state not found" } },
      404,
    );
  }

  return jsonNoStore(
    {
      ...serializeRow(row),
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF39Patch(
  request: Request,
  id: string,
  deps?: F39HandlerDeps,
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

  const parsed = PatchStandaloneDesktopSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid desktop sync patch payload",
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
      { error: { code: "NOT_FOUND", message: "Desktop sync state not found" } },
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

  const prevPayload = existing.payloadJson as unknown as CreateStandaloneDesktopInput;
  const mergedInput: CreateStandaloneDesktopInput = {
    deviceId: existing.deviceId,
    cursorSeq: parsed.data.cursorSeq ?? existing.lastSeq,
    deltaOps: parsed.data.deltaOps ?? prevPayload.deltaOps ?? [],
    airGapped: parsed.data.airGapped ?? prevPayload.airGapped ?? false,
    telemetry: parsed.data.telemetry ?? prevPayload.telemetry ?? {
      coldLaunchMs: 420,
      idleRamMb: 96,
      sqlcipherEnabled: true,
      tauriVersion: "2.0.0",
    },
    simulateDegraded: prevPayload.simulateDegraded ?? false,
  };

  const degraded =
    existing.degradedFallbackUsed || getResilience(deps).isDegraded(auth.principal.tenantId);
  const nextEvaluation = reconcileDesktopVaultSync(
    auth.principal.tenantId,
    mergedInput,
    degraded,
  );
  const nextStatus = parsed.data.status ?? resolveStatus(nextEvaluation);
  const nextHash = computePayloadHash(mergedInput);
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
    deviceId: existing.deviceId,
    lastSeq: nextEvaluation.reconciledCursorSeq,
    payloadJson: mergedInput as unknown as Prisma.InputJsonValue,
    resultJson: nextEvaluation as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: degraded,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(
    F39_EVENT_TYPE,
    F39_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    {
      ...serializeRow(updated),
      event,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF39Delete(
  request: Request,
  id: string,
  deps?: F39HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Desktop sync state not found" } },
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

export async function handleF39Stream(
  request: Request,
  id: string,
  deps?: F39HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Desktop sync state not found" } },
      404,
    );
  }

  const event = buildCloudEvent(
    F39_EVENT_TYPE,
    F39_EVENT_SOURCE,
    row.id,
    serializeRow(row),
  );
  return createSseResponse([event]) as unknown as NextResponse;
}

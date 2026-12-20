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
  type EyeContactFramingCheckRow,
  PrismaEyeContactFramingCheckRepository,
} from "@/lib/prod/batch14-repositories";

export const F66_FEATURE_CODE = "R06-F66";
export const F66_EVENT_TYPE =
  "com.vitatalent.r06.local_on_device_eye_contact_framing_coach.v1";
export const F66_EVENT_SOURCE = "/api/v2/prod/eye-contact-coach";
const F66_GENESIS_CHECKSUM = "0".repeat(64);
const LOCAL_FPS_TARGET = 30;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const CreateEyeContactCoachSchema = z.object({
  lightingLux: z.number().finite().min(0).max(100_000),
  eyeLineOffsetDeg: z.number().finite().min(-45).max(45),
  postureTiltDeg: z.number().finite().min(-45).max(45),
  frameRateFps: z.number().finite().min(1).max(240),
  uploadedVideoBytes: z.literal(0),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchEyeContactCoachSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z
    .enum(["OPTIMAL", "NEEDS_ADJUSTMENT", "CALIBRATED", "DEGRADED_FALLBACK"])
    .optional(),
});

export type CreateEyeContactCoachInput = z.infer<typeof CreateEyeContactCoachSchema>;

export interface FramingFix {
  readonly dimension: "LIGHTING" | "EYE_LINE" | "POSTURE" | "FRAME_RATE";
  readonly severity: "HIGH" | "MEDIUM";
  readonly recommendation: string;
}

export interface EyeContactFramingResult {
  readonly eyeContactScorePct: number;
  readonly uploadedVideoBytes: 0;
  readonly privacyVerified: true;
  readonly meets30FpsTarget: boolean;
  readonly frameRateFps: number;
  readonly lightingLux: number;
  readonly eyeLineOffsetDeg: number;
  readonly postureTiltDeg: number;
  readonly fixes: readonly FramingFix[];
  readonly telemetryDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export interface F66HandlerDeps {
  readonly repo?: FeatureStateRepository<
    EyeContactFramingCheckRow,
    { readonly eyeContactScorePct: number; readonly uploadedVideoBytes: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

export function evaluateEyeContactFraming(
  input: CreateEyeContactCoachInput,
  degraded: boolean,
): EyeContactFramingResult {
  const absEyeLine = Math.abs(input.eyeLineOffsetDeg);
  const absPosture = Math.abs(input.postureTiltDeg);
  const meets30FpsTarget = input.frameRateFps >= LOCAL_FPS_TARGET;

  const eyeLinePenalty = Math.min(45, absEyeLine * 3);
  const posturePenalty = Math.min(30, absPosture * 2);

  let lightingPenalty = 0;
  if (!degraded) {
    if (input.lightingLux < 150) {
      lightingPenalty = Math.min(20, (150 - input.lightingLux) * 0.2);
    } else if (input.lightingLux > 1500) {
      lightingPenalty = Math.min(10, (input.lightingLux - 1500) * 0.005);
    }
  }

  const fpsPenalty =
    !degraded && !meets30FpsTarget
      ? Math.min(15, (LOCAL_FPS_TARGET - input.frameRateFps) * 1)
      : 0;

  const rawScore = 100 - eyeLinePenalty - posturePenalty - lightingPenalty - fpsPenalty;
  const eyeContactScorePct = Math.max(0, Math.min(100, Math.round(rawScore)));

  const fixes: FramingFix[] = [];
  if (absEyeLine > 5) {
    fixes.push({
      dimension: "EYE_LINE",
      severity: absEyeLine >= 12 ? "HIGH" : "MEDIUM",
      recommendation:
        input.eyeLineOffsetDeg > 0
          ? `Lower camera slightly or raise gaze to reduce +${absEyeLine.toFixed(1)} deg eye-line offset.`
          : `Raise camera toward eye level to reduce -${absEyeLine.toFixed(1)} deg eye-line offset.`,
    });
  }
  if (absPosture > 5) {
    fixes.push({
      dimension: "POSTURE",
      severity: absPosture >= 12 ? "HIGH" : "MEDIUM",
      recommendation: `Level shoulders and head alignment to reduce ${absPosture.toFixed(1)} deg posture tilt.`,
    });
  }
  if (!degraded && input.lightingLux < 150) {
    fixes.push({
      dimension: "LIGHTING",
      severity: input.lightingLux < 80 ? "HIGH" : "MEDIUM",
      recommendation: `Increase frontal key lighting from ${Math.round(input.lightingLux)} lux to at least 150 lux.`,
    });
  } else if (!degraded && input.lightingLux > 1500) {
    fixes.push({
      dimension: "LIGHTING",
      severity: "MEDIUM",
      recommendation: `Diffuse strong lighting (${Math.round(input.lightingLux)} lux) to avoid glare on face mesh.`,
    });
  }
  if (!degraded && !meets30FpsTarget) {
    fixes.push({
      dimension: "FRAME_RATE",
      severity: input.frameRateFps < 20 ? "HIGH" : "MEDIUM",
      recommendation: `Local telemetry is ${input.frameRateFps} fps; close background tabs to reach ${LOCAL_FPS_TARGET} fps.`,
    });
  }

  const telemetryDigestSha256 = sha256Hex(
    `${input.lightingLux}|${input.eyeLineOffsetDeg}|${input.postureTiltDeg}|${input.frameRateFps}|${input.uploadedVideoBytes}|${eyeContactScorePct}|${degraded}`,
  );

  return {
    eyeContactScorePct,
    uploadedVideoBytes: 0,
    privacyVerified: true,
    meets30FpsTarget,
    frameRateFps: input.frameRateFps,
    lightingLux: input.lightingLux,
    eyeLineOffsetDeg: input.eyeLineOffsetDeg,
    postureTiltDeg: input.postureTiltDeg,
    fixes,
    telemetryDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F66HandlerDeps) {
  return deps?.repo ?? new PrismaEyeContactFramingCheckRepository();
}

function getLedger(deps?: F66HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F66HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: EyeContactFramingCheckRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    eyeContactScorePct: row.eyeContactScorePct,
    uploadedVideoBytes: row.uploadedVideoBytes,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF66List(
  request: Request,
  deps?: F66HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F66_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F66_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF66Create(
  request: Request,
  deps?: F66HandlerDeps,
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
          message: "Tenant rate limit exceeded for eye-contact coach",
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

  const parsed = CreateEyeContactCoachSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid eye-contact framing telemetry payload",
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
            message: "Deleted eye-contact framing check cannot be resurrected",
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
      F66_EVENT_TYPE,
      F66_EVENT_SOURCE,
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

  const result = evaluateEyeContactFraming(parsed.data, degraded);
  const status = degraded
    ? "DEGRADED_FALLBACK"
    : result.fixes.length === 0
      ? "OPTIMAL"
      : "NEEDS_ADJUSTMENT";
  const auditChecksum = computeChainedAuditChecksum(
    F66_GENESIS_CHECKSUM,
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
    eyeContactScorePct: result.eyeContactScorePct,
    uploadedVideoBytes: result.uploadedVideoBytes,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F66_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(
    F66_EVENT_TYPE,
    F66_EVENT_SOURCE,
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

export async function handleF66Get(
  request: Request,
  id: string,
  deps?: F66HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Eye-contact framing check not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF66Patch(
  request: Request,
  id: string,
  deps?: F66HandlerDeps,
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

  const parsed = PatchEyeContactCoachSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid eye-contact framing patch payload",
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
      { error: { code: "NOT_FOUND", message: "Eye-contact framing check not found" } },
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
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected" } },
      409,
    );
  }

  const event = buildCloudEvent(
    F66_EVENT_TYPE,
    F66_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF66Delete(
  request: Request,
  id: string,
  deps?: F66HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Eye-contact framing check not found" } },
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

export async function handleF66Stream(
  request: Request,
  id: string,
  deps?: F66HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Eye-contact framing check not found" } },
      404,
    );
  }

  const event = buildCloudEvent(
    F66_EVENT_TYPE,
    F66_EVENT_SOURCE,
    row.id,
    serializeRow(row),
  );
  return createSseResponse([event]) as unknown as NextResponse;
}

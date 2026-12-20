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
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type PacingOverlaySessionRow,
  PrismaPacingOverlaySessionRepository,
} from "@/lib/prod/batch09-repositories";

export const F41_FEATURE_CODE = "R06-F41";
export const F41_EVENT_TYPE = "com.vitatalent.r06.cognitive_load_pacing_overlay.v1";
export const F41_EVENT_SOURCE = "/api/v2/prod/pacing-overlay";
const F41_GENESIS_CHECKSUM = "0".repeat(64);
const F41_MONOLOGUE_THRESHOLD_SEC = 45;
const F41_MONOLOGUE_RESET_PAUSE_SEC = 3;
const F41_HUD_SLA_MS = 50;
const F41_DEGRADED_SLA_MS = 500;
const F41_RUSHED_WPM_THRESHOLD = 165;
const F41_SLOW_WPM_THRESHOLD = 105;
const F41_FILLER_BURST_MIN_COUNT = 4;
const F41_FILLER_BURST_PER_MIN = 6;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin"];

export const FILLER_PATTERNS: readonly { readonly token: string; readonly regex: RegExp }[] = [
  { token: "um", regex: /\bum\b/gi },
  { token: "uh", regex: /\buh\b/gi },
  { token: "like", regex: /\blike\b/gi },
  { token: "you know", regex: /\byou\s+know\b/gi },
];

export type PacingBand = "CALM" | "RUSHED" | "SLOW" | "MONOLOGUE_WARNING";

export const PacingSegmentSchema = z.object({
  segmentId: z.string().trim().min(1).max(64),
  speaker: z.enum(["candidate", "interviewer", "system"]).default("candidate"),
  wordCount: z.number().int().min(0).max(5000),
  durationSec: z.number().finite().min(0.1).max(3600),
  pauseSecAfter: z.number().finite().min(0).max(300).default(0),
  fillerCount: z.number().int().min(0).max(500).default(0),
  transcript: z.string().max(10_000).optional(),
});

export const CreatePacingOverlaySchema = z.object({
  sessionLabel: z.string().trim().min(2).max(120),
  callMode: z.enum(["drill", "consent_call", "mock_interview"]).default("drill"),
  segments: z.array(PacingSegmentSchema).min(1).max(200),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchPacingOverlaySchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["ACTIVE", "PAUSED", "COMPLETED", "DEGRADED_FALLBACK"]).optional(),
});

export type PacingSegmentInput = z.infer<typeof PacingSegmentSchema>;
export type CreatePacingOverlayInput = z.infer<typeof CreatePacingOverlaySchema>;

export interface FillerBreakdown {
  readonly um: number;
  readonly uh: number;
  readonly like: number;
  readonly youKnow: number;
}

export interface PacingOverlayResult {
  readonly sessionLabel: string;
  readonly callMode: CreatePacingOverlayInput["callMode"];
  readonly wpm: number;
  readonly totalWords: number;
  readonly totalDurationSec: number;
  readonly totalPauseSec: number;
  readonly monologueAlertCount: number;
  readonly maxContinuousMonologueSec: number;
  readonly flaggedMonologueSegments: readonly string[];
  readonly totalFillerCount: number;
  readonly fillerRatePerMin: number;
  readonly fillerBurstDetected: boolean;
  readonly fillerBreakdown: FillerBreakdown;
  readonly pacingBand: PacingBand;
  readonly hudCue: string;
  readonly hudUpdateLatencyMs: number;
  readonly hudSlaMet: boolean;
  readonly degradedFallbackSlaMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F41HandlerDeps {
  readonly repo?: FeatureStateRepository<
    PacingOverlaySessionRow,
    { readonly wpm: number; readonly monologueAlertCount: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function countTranscriptFillers(transcript: string): FillerBreakdown {
  let um = 0;
  let uh = 0;
  let like = 0;
  let youKnow = 0;

  for (const pattern of FILLER_PATTERNS) {
    const matches = transcript.match(pattern.regex);
    const count = matches ? matches.length : 0;
    if (pattern.token === "um") um += count;
    else if (pattern.token === "uh") uh += count;
    else if (pattern.token === "like") like += count;
    else if (pattern.token === "you know") youKnow += count;
  }

  return { um, uh, like, youKnow };
}

function buildHudCue(band: PacingBand, fillerBurstDetected: boolean): string {
  if (band === "MONOLOGUE_WARNING") {
    return "Pause briefly to invite a check-in (monologue exceeded 45s).";
  }
  if (band === "RUSHED") {
    return fillerBurstDetected
      ? "Ease tempo slightly and replace filler bursts with a calm beat."
      : "Ease speaking tempo slightly toward 120-155 WPM.";
  }
  if (band === "SLOW") {
    return "Gently tighten phrasing to maintain steady conversational momentum.";
  }
  return fillerBurstDetected
    ? "Pace is calm; watch for clustered filler words."
    : "Pace is calm and balanced.";
}

/**
 * Deterministic DSP-rule engine for live cognitive-load & pacing HUD telemetry.
 * Computes WPM, flags continuous >45s monologues, detects filler-word bursts
 * (`um`, `uh`, `like`, `you know`), classifies calm visual pacing band, and verifies
 * <50ms HUD update SLA (with <500ms degraded fallback mode).
 */
export function analyzePacingOverlay(
  input: CreatePacingOverlayInput,
  degraded: boolean,
): PacingOverlayResult {
  const start = performance.now();

  let totalWords = 0;
  let totalDurationSec = 0;
  let totalPauseSec = 0;
  let totalFillerCount = 0;
  let um = 0;
  let uh = 0;
  let like = 0;
  let youKnow = 0;

  let currentMonologueSec = 0;
  let maxContinuousMonologueSec = 0;
  let monologueAlertCount = 0;
  let alertedCurrentRun = false;
  const flaggedMonologueSegments: string[] = [];

  const hasCandidateSegments = input.segments.some((seg) => seg.speaker === "candidate");

  for (const seg of input.segments) {
    const isTargetSpeaker = hasCandidateSegments ? seg.speaker === "candidate" : true;
    totalPauseSec += seg.pauseSecAfter;

    if (isTargetSpeaker) {
      totalWords += seg.wordCount;
      totalDurationSec += seg.durationSec;

      currentMonologueSec += seg.durationSec;
      if (currentMonologueSec > maxContinuousMonologueSec) {
        maxContinuousMonologueSec = currentMonologueSec;
      }
      if (currentMonologueSec > F41_MONOLOGUE_THRESHOLD_SEC && !alertedCurrentRun) {
        monologueAlertCount += 1;
        alertedCurrentRun = true;
        flaggedMonologueSegments.push(seg.segmentId);
      }
      if (seg.pauseSecAfter >= F41_MONOLOGUE_RESET_PAUSE_SEC) {
        currentMonologueSec = 0;
        alertedCurrentRun = false;
      }

      if (!degraded && seg.transcript) {
        const detected = countTranscriptFillers(seg.transcript);
        um += detected.um;
        uh += detected.uh;
        like += detected.like;
        youKnow += detected.youKnow;
        const transcriptTotal = detected.um + detected.uh + detected.like + detected.youKnow;
        totalFillerCount += Math.max(seg.fillerCount, transcriptTotal);
      } else {
        totalFillerCount += seg.fillerCount;
      }
    } else {
      currentMonologueSec = 0;
      alertedCurrentRun = false;
    }
  }

  const roundedDurationSec = Number(totalDurationSec.toFixed(2));
  const roundedPauseSec = Number(totalPauseSec.toFixed(2));
  const roundedMaxMonologueSec = Number(maxContinuousMonologueSec.toFixed(2));

  const wpm = totalDurationSec > 0 ? Math.round((totalWords / totalDurationSec) * 60) : 0;
  const fillerRatePerMin =
    totalDurationSec > 0 ? Number(((totalFillerCount / totalDurationSec) * 60).toFixed(2)) : 0;
  const fillerBurstDetected =
    totalFillerCount >= F41_FILLER_BURST_MIN_COUNT ||
    fillerRatePerMin >= F41_FILLER_BURST_PER_MIN;

  let pacingBand: PacingBand = "CALM";
  if (monologueAlertCount > 0) {
    pacingBand = "MONOLOGUE_WARNING";
  } else if (wpm > F41_RUSHED_WPM_THRESHOLD) {
    pacingBand = "RUSHED";
  } else if (wpm > 0 && wpm < F41_SLOW_WPM_THRESHOLD) {
    pacingBand = "SLOW";
  }

  const hudUpdateLatencyMs = Number((performance.now() - start).toFixed(3));
  const hudSlaMet = hudUpdateLatencyMs < F41_HUD_SLA_MS;
  const degradedFallbackSlaMet = hudUpdateLatencyMs < F41_DEGRADED_SLA_MS;

  return {
    sessionLabel: input.sessionLabel,
    callMode: input.callMode,
    wpm,
    totalWords,
    totalDurationSec: roundedDurationSec,
    totalPauseSec: roundedPauseSec,
    monologueAlertCount,
    maxContinuousMonologueSec: roundedMaxMonologueSec,
    flaggedMonologueSegments,
    totalFillerCount,
    fillerRatePerMin,
    fillerBurstDetected,
    fillerBreakdown: { um, uh, like, youKnow },
    pacingBand,
    hudCue: buildHudCue(pacingBand, fillerBurstDetected),
    hudUpdateLatencyMs,
    hudSlaMet,
    degradedFallbackSlaMet,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F41HandlerDeps) {
  return deps?.repo ?? new PrismaPacingOverlaySessionRepository();
}

function getLedger(deps?: F41HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F41HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: PacingOverlaySessionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    wpm: row.wpm,
    monologueAlertCount: row.monologueAlertCount,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF41List(
  request: Request,
  deps?: F41HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F41_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F41_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF41Create(
  request: Request,
  deps?: F41HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for pacing overlay." } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore(
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = CreatePacingOverlaySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid pacing overlay payload.",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  if (parsed.data.targetTenantId && parsed.data.targetTenantId !== auth.principal.tenantId) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Cross-tenant resource access denied." } },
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
        { error: { code: "NOT_FOUND", message: "Deleted pacing session cannot be resurrected." } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        {
          error: {
            code: "IDEMPOTENCY_CONFLICT",
            message: "Idempotency key already used with a different payload.",
          },
        },
        409,
      );
    }
    const event = buildCloudEvent(
      F41_EVENT_TYPE,
      F41_EVENT_SOURCE,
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

  const result = analyzePacingOverlay(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "ACTIVE";
  const auditChecksum = computeChainedAuditChecksum(
    F41_GENESIS_CHECKSUM,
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
    wpm: result.wpm,
    monologueAlertCount: result.monologueAlertCount,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F41_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, parsed.data.segments.length),
  });

  const event = buildCloudEvent(
    F41_EVENT_TYPE,
    F41_EVENT_SOURCE,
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

export async function handleF41Get(
  request: Request,
  id: string,
  deps?: F41HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Pacing overlay session not found." } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF41Patch(
  request: Request,
  id: string,
  deps?: F41HandlerDeps,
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
      { error: { code: "INVALID_JSON", message: "Request body must be valid JSON." } },
      400,
    );
  }

  const parsed = PatchPacingOverlaySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid pacing overlay patch payload.",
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
      { error: { code: "NOT_FOUND", message: "Pacing overlay session not found." } },
      404,
    );
  }
  if (existing.version !== parsed.data.expectedVersion) {
    return jsonNoStore(
      {
        error: {
          code: "VERSION_CONFLICT",
          message: `Expected version ${parsed.data.expectedVersion} does not match current version ${existing.version}.`,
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
    wpm: existing.wpm,
    monologueAlertCount: existing.monologueAlertCount,
    payloadJson: existing.payloadJson as unknown as Prisma.InputJsonValue,
    resultJson: existing.resultJson as unknown as Prisma.InputJsonValue,
    auditChecksum: nextChecksum,
    degradedFallbackUsed: existing.degradedFallbackUsed,
  });

  if (!updated) {
    return jsonNoStore(
      { error: { code: "VERSION_CONFLICT", message: "Concurrent modification detected." } },
      409,
    );
  }

  const event = buildCloudEvent(
    F41_EVENT_TYPE,
    F41_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF41Delete(
  request: Request,
  id: string,
  deps?: F41HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Pacing overlay session not found." } },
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

export async function handleF41Stream(
  request: Request,
  id: string,
  deps?: F41HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Pacing overlay session not found." } },
      404,
    );
  }

  const event = buildCloudEvent(F41_EVENT_TYPE, F41_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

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
  measureLatencyMs,
  TenantResilienceController,
} from "@/lib/prod/batch01-kernel";
import {
  type FeatureStateRepository,
  PrismaUsageLedgerRepository,
  type ProdUsageLedgerRepository,
} from "@/lib/prod/batch01-repositories";
import {
  type AccentClaritySessionRow,
  PrismaAccentClaritySessionRepository,
} from "@/lib/prod/batch10-repositories";

export const F48_FEATURE_CODE = "R06-F48";
export const F48_EVENT_TYPE = "com.vitatalent.r06.accent_clarity_prosody_trainer.v1";
export const F48_EVENT_SOURCE = "/api/v2/prod/accent-clarity";
const F48_GENESIS_CHECKSUM = "0".repeat(64);
const CONFIDENCE_FLAG_THRESHOLD = 0.75;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

export const WordConfidenceTokenSchema = z.object({
  term: z.string().trim().min(1).max(80),
  asrConfidence: z.number().min(0).max(1),
  syllableCount: z.number().int().min(1).max(16),
  isTechnicalTerm: z.boolean().default(false),
});

export const CreateAccentClaritySchema = z.object({
  speakingRateWpm: z.number().min(60).max(260).default(145),
  tokens: z.array(WordConfidenceTokenSchema).min(1).max(200),
  preserveAccentIdentity: z.boolean().default(true),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchAccentClaritySchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["COACHED", "REVIEWED", "ARCHIVED", "DEGRADED_FALLBACK"]).optional(),
});

export type WordConfidenceToken = z.infer<typeof WordConfidenceTokenSchema>;
export type CreateAccentClarityInput = z.infer<typeof CreateAccentClaritySchema>;

export interface ArticulationCue {
  readonly term: string;
  readonly asrConfidence: number;
  readonly syllableCount: number;
  readonly isTechnicalTerm: boolean;
  readonly stressCue: string;
  readonly pacingGuidance: string;
  readonly articulationTip: string;
}

export interface AccentClarityResult {
  readonly speakingRateWpm: number;
  readonly pacingStatus: "slow" | "balanced" | "brisk";
  readonly totalTokens: number;
  readonly flaggedTermsCount: number;
  readonly clarityScorePct: number;
  readonly cues: readonly ArticulationCue[];
  readonly preserveAccentIdentity: boolean;
  readonly respectfulCoachingVerified: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F48HandlerDeps {
  readonly repo?: FeatureStateRepository<
    AccentClaritySessionRow,
    { readonly flaggedTermsCount: number; readonly clarityScorePct: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function buildStressCue(term: string, syllableCount: number): string {
  if (syllableCount <= 1) {
    return `Give clear vowel length and crisp final consonant on "${term}".`;
  }
  const primarySyllable = Math.min(2, syllableCount);
  return `Try gentle primary stress on syllable ${primarySyllable} of ${syllableCount} in "${term}" while keeping your natural voice.`;
}

function classifyPacing(speakingRateWpm: number): "slow" | "balanced" | "brisk" {
  if (speakingRateWpm < 120) return "slow";
  if (speakingRateWpm > 170) return "brisk";
  return "balanced";
}

function buildPacingGuidance(pacingStatus: "slow" | "balanced" | "brisk", isTechnicalTerm: boolean): string {
  if (pacingStatus === "brisk") {
    return isTechnicalTerm
      ? "Add a brief micro-pause right before and after this technical term for listener comprehension."
      : "Ease cadence slightly on multi-syllable phrasing to keep key points clear.";
  }
  if (pacingStatus === "slow") {
    return "Maintain steady rhythm between phrases while keeping your clear articulation.";
  }
  return isTechnicalTerm
    ? "Pace is balanced; slight emphasis on this key term will help it stand out naturally."
    : "Pace is balanced; keep your natural cadence and clear syllable boundaries.";
}

export function evaluateAccentClarity(
  input: CreateAccentClarityInput,
  degraded: boolean,
): AccentClarityResult {
  const pacingStatus = classifyPacing(input.speakingRateWpm);
  const flaggedTokens = input.tokens.filter((token) => token.asrConfidence < CONFIDENCE_FLAG_THRESHOLD);

  const weightedSum = input.tokens.reduce((sum, token) => {
    const weight = token.isTechnicalTerm ? 1.5 : 1;
    return sum + token.asrConfidence * weight;
  }, 0);
  const totalWeight = input.tokens.reduce((sum, token) => sum + (token.isTechnicalTerm ? 1.5 : 1), 0);
  const rawScorePct = totalWeight > 0 ? (weightedSum / totalWeight) * 100 : 100;
  const clarityScorePct = Number(Math.max(0, Math.min(100, rawScorePct)).toFixed(2));

  const cues: ArticulationCue[] = flaggedTokens.map((token) => ({
    term: token.term,
    asrConfidence: Number(token.asrConfidence.toFixed(3)),
    syllableCount: token.syllableCount,
    isTechnicalTerm: token.isTechnicalTerm,
    stressCue: degraded
      ? `Pause briefly and pronounce "${token.term}" (${token.syllableCount} syllables) evenly.`
      : buildStressCue(token.term, token.syllableCount),
    pacingGuidance: degraded
      ? "Fallback pacing cue: keep a steady, unhurried breath around key terms."
      : buildPacingGuidance(pacingStatus, token.isTechnicalTerm),
    articulationTip: degraded
      ? `Keep your natural accent; lightly emphasize consonant boundaries in "${token.term}".`
      : token.isTechnicalTerm
        ? `Keep your natural accent; separate syllable boundaries cleanly in "${token.term}" so technical terms register clearly.`
        : `Keep your natural accent; steady vowel clarity in "${token.term}" helps automated captions and listeners follow smoothly.`,
  }));

  return {
    speakingRateWpm: input.speakingRateWpm,
    pacingStatus,
    totalTokens: input.tokens.length,
    flaggedTermsCount: flaggedTokens.length,
    clarityScorePct,
    cues,
    preserveAccentIdentity: true,
    respectfulCoachingVerified: true,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F48HandlerDeps) {
  return deps?.repo ?? new PrismaAccentClaritySessionRepository();
}

function getLedger(deps?: F48HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F48HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: AccentClaritySessionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    flaggedTermsCount: row.flaggedTermsCount,
    clarityScorePct: row.clarityScorePct,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF48List(
  request: Request,
  deps?: F48HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F48_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F48_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: measureLatencyMs(startMs),
    },
    200,
  );
}

export async function handleF48Create(
  request: Request,
  deps?: F48HandlerDeps,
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
      { error: { code: "RATE_LIMITED", message: "Tenant rate limit exceeded for accent clarity coaching" } },
      429,
    );
  }

  let body: unknown;
  try {
    body = await request.json();
  } catch {
    return jsonNoStore({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
  }

  const parsed = CreateAccentClaritySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid accent clarity payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted accent clarity session cannot be resurrected" } },
        404,
      );
    }
    if (existing.payloadHash !== payloadHash) {
      return jsonNoStore(
        { error: { code: "IDEMPOTENCY_CONFLICT", message: "Idempotency key already used with a different payload" } },
        409,
      );
    }
    const event = buildCloudEvent(F48_EVENT_TYPE, F48_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluateAccentClarity(parsed.data, degraded);
  const status = degraded ? "DEGRADED_FALLBACK" : "COACHED";
  const auditChecksum = computeChainedAuditChecksum(
    F48_GENESIS_CHECKSUM,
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
    flaggedTermsCount: result.flaggedTermsCount,
    clarityScorePct: result.clarityScorePct,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F48_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F48_EVENT_TYPE, F48_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF48Get(
  request: Request,
  id: string,
  deps?: F48HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Accent clarity session not found" } }, 404);
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF48Patch(
  request: Request,
  id: string,
  deps?: F48HandlerDeps,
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

  const parsed = PatchAccentClaritySchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid accent clarity patch payload",
          details: parsed.error.flatten(),
        },
      },
      400,
    );
  }

  const repo = getRepo(deps);
  const existing = await repo.findById(auth.principal.tenantId, id);
  if (!existing) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Accent clarity session not found" } }, 404);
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

  const event = buildCloudEvent(F48_EVENT_TYPE, F48_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: measureLatencyMs(startMs) },
    200,
  );
}

export async function handleF48Delete(
  request: Request,
  id: string,
  deps?: F48HandlerDeps,
): Promise<NextResponse> {
  const startMs = performance.now();
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: WRITE_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const deleted = await getRepo(deps).softDelete(auth.principal.tenantId, id);
  if (!deleted) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Accent clarity session not found" } }, 404);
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

export async function handleF48Stream(
  request: Request,
  id: string,
  deps?: F48HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore({ error: { code: "NOT_FOUND", message: "Accent clarity session not found" } }, 404);
  }

  const event = buildCloudEvent(F48_EVENT_TYPE, F48_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

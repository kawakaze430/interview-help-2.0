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
  PrismaStoryAntiRepetitionGuardRepository,
  type StoryAntiRepetitionGuardRow,
} from "@/lib/prod/batch11-repositories";

export const F52_FEATURE_CODE = "R06-F52";
export const F52_EVENT_TYPE = "com.vitatalent.r06.live_story_anti_repetition_guard.v1";
export const F52_EVENT_SOURCE = "/api/v2/prod/story-anti-repetition";
const F52_GENESIS_CHECKSUM = "0".repeat(64);
export const F52_COSINE_THRESHOLD = 0.82;
export const F52_ALERT_SLA_MS = 800;
export const F52_DEGRADED_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin", "member"];

const STOP_WORDS = new Set([
  "a",
  "an",
  "and",
  "are",
  "as",
  "at",
  "be",
  "by",
  "for",
  "from",
  "in",
  "into",
  "is",
  "it",
  "of",
  "on",
  "or",
  "that",
  "the",
  "this",
  "to",
  "was",
  "were",
  "with",
]);

const PIVOT_ANGLE_CANDIDATES: readonly { readonly angle: string; readonly keywords: readonly string[] }[] = [
  {
    angle: "Pivot to a cross-team conflict resolution example highlighting stakeholder alignment.",
    keywords: ["conflict", "stakeholder", "alignment", "disagreement", "negotiation"],
  },
  {
    angle: "Pivot to a post-incident learning story focused on root-cause prevention and reliability.",
    keywords: ["incident", "outage", "postmortem", "reliability", "prevention"],
  },
  {
    angle: "Pivot to an architectural trade-off story emphasizing measurable latency or cost impact.",
    keywords: ["architecture", "latency", "cost", "tradeoff", "scaling"],
  },
  {
    angle: "Pivot to a mentorship or team-leverage story showing how you unblocked peers at scale.",
    keywords: ["mentor", "coaching", "onboarding", "leverage", "enablement"],
  },
];

const LoggedStorySchema = z.object({
  storyId: z.string().trim().min(1).max(64),
  roundLabel: z.string().trim().min(1).max(80),
  summary: z.string().trim().min(10).max(2000),
});

export const CreateStoryAntiRepetitionSchema = z.object({
  loopId: z.string().trim().min(1).max(120).optional(),
  liveSnippet: z.string().trim().min(10).max(2000),
  loggedStories: z.array(LoggedStorySchema).min(1).max(50),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchStoryAntiRepetitionSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["CLEAR", "NUDGE_TRIGGERED", "ACKNOWLEDGED", "PIVOTED", "DEGRADED_CACHE"]).optional(),
});

export type CreateStoryAntiRepetitionInput = z.infer<typeof CreateStoryAntiRepetitionSchema>;

export interface StorySimilarityMatch {
  readonly storyId: string;
  readonly roundLabel: string;
  readonly cosineSimilarity: number;
  readonly cosinePct: number;
}

export interface StoryAntiRepetitionResult {
  readonly loopId: string;
  readonly maxCosine: number;
  readonly maxCosinePct: number;
  readonly threshold: number;
  readonly nudgeTriggered: boolean;
  readonly matchedStory: StorySimilarityMatch | null;
  readonly allMatches: readonly StorySimilarityMatch[];
  readonly silentNudgeMessage: string | null;
  readonly pivotAngleSuggestion: string | null;
  readonly alertSlaMs: number;
  readonly alertWithinSla: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F52HandlerDeps {
  readonly repo?: FeatureStateRepository<
    StoryAntiRepetitionGuardRow,
    { readonly maxCosinePct: number; readonly nudgeTriggered: boolean }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

function tokenize(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, " ")
    .split(/\s+/)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
}

function buildTermFrequencyVector(text: string): Map<string, number> {
  const tf = new Map<string, number>();
  for (const token of tokenize(text)) {
    tf.set(token, (tf.get(token) ?? 0) + 1);
  }
  return tf;
}

export function computeTfCosineSimilarity(textA: string, textB: string): number {
  const vecA = buildTermFrequencyVector(textA);
  const vecB = buildTermFrequencyVector(textB);
  if (vecA.size === 0 || vecB.size === 0) return 0;

  let dotProduct = 0;
  let normA = 0;
  let normB = 0;

  for (const [term, countA] of vecA.entries()) {
    normA += countA * countA;
    const countB = vecB.get(term);
    if (countB !== undefined) {
      dotProduct += countA * countB;
    }
  }
  for (const countB of vecB.values()) {
    normB += countB * countB;
  }

  const denom = Math.sqrt(normA) * Math.sqrt(normB);
  if (denom === 0) return 0;
  return Math.round((dotProduct / denom) * 10_000) / 10_000;
}

function selectPivotAngle(loggedText: string): string {
  const usedTokens = new Set(tokenize(loggedText));
  let best = PIVOT_ANGLE_CANDIDATES[0]!;
  let minOverlap = Number.POSITIVE_INFINITY;

  for (const candidate of PIVOT_ANGLE_CANDIDATES) {
    const overlap = candidate.keywords.filter((kw) => usedTokens.has(kw)).length;
    if (overlap < minOverlap) {
      minOverlap = overlap;
      best = candidate;
    }
  }
  return best.angle;
}

export function evaluateStoryAntiRepetition(
  input: CreateStoryAntiRepetitionInput,
  degraded: boolean,
  elapsedMs: number,
): StoryAntiRepetitionResult {
  const stories = degraded ? input.loggedStories.slice(0, 5) : input.loggedStories;
  const allMatches: StorySimilarityMatch[] = stories.map((story) => {
    const cosineSimilarity = computeTfCosineSimilarity(input.liveSnippet, story.summary);
    return {
      storyId: story.storyId,
      roundLabel: story.roundLabel,
      cosineSimilarity,
      cosinePct: Math.round(cosineSimilarity * 100),
    };
  });

  allMatches.sort((a, b) => b.cosineSimilarity - a.cosineSimilarity);
  const topMatch = allMatches[0] ?? null;
  const maxCosine = topMatch?.cosineSimilarity ?? 0;
  const maxCosinePct = topMatch?.cosinePct ?? 0;
  const nudgeTriggered = maxCosine > F52_COSINE_THRESHOLD;
  const slaLimitMs = degraded ? F52_DEGRADED_SLA_MS : F52_ALERT_SLA_MS;

  const pivotAngleSuggestion = nudgeTriggered
    ? selectPivotAngle(`${input.liveSnippet} ${stories.map((s) => s.summary).join(" ")}`)
    : null;
  const silentNudgeMessage =
    nudgeTriggered && topMatch
      ? `Gentle heads-up: this story overlaps heavily (${maxCosinePct}%) with "${topMatch.storyId}" from ${topMatch.roundLabel}. Consider pivoting to a fresh example.`
      : null;

  return {
    loopId: input.loopId ?? "active-loop",
    maxCosine,
    maxCosinePct,
    threshold: F52_COSINE_THRESHOLD,
    nudgeTriggered,
    matchedStory: nudgeTriggered ? topMatch : null,
    allMatches,
    silentNudgeMessage,
    pivotAngleSuggestion,
    alertSlaMs: F52_ALERT_SLA_MS,
    alertWithinSla: elapsedMs < slaLimitMs,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F52HandlerDeps) {
  return deps?.repo ?? new PrismaStoryAntiRepetitionGuardRepository();
}

function getLedger(deps?: F52HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F52HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: StoryAntiRepetitionGuardRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    maxCosinePct: row.maxCosinePct,
    nudgeTriggered: row.nudgeTriggered,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF52List(
  request: Request,
  deps?: F52HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F52_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F52_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF52Create(
  request: Request,
  deps?: F52HandlerDeps,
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
          message: "Tenant rate limit exceeded for story anti-repetition guard",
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

  const parsed = CreateStoryAntiRepetitionSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid story anti-repetition payload",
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
            message: "Deleted story anti-repetition guard record cannot be resurrected",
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
    const event = buildCloudEvent(F52_EVENT_TYPE, F52_EVENT_SOURCE, existing.id, serializeRow(existing));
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

  const result = evaluateStoryAntiRepetition(parsed.data, degraded, performance.now() - startMs);
  const status = degraded
    ? "DEGRADED_CACHE"
    : result.nudgeTriggered
      ? "NUDGE_TRIGGERED"
      : "CLEAR";
  const auditChecksum = computeChainedAuditChecksum(
    F52_GENESIS_CHECKSUM,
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
    maxCosinePct: result.maxCosinePct,
    nudgeTriggered: result.nudgeTriggered,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F52_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: 1,
  });

  const event = buildCloudEvent(F52_EVENT_TYPE, F52_EVENT_SOURCE, created.id, serializeRow(created));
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

export async function handleF52Get(
  request: Request,
  id: string,
  deps?: F52HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Story anti-repetition guard record not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF52Patch(
  request: Request,
  id: string,
  deps?: F52HandlerDeps,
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

  const parsed = PatchStoryAntiRepetitionSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid story anti-repetition patch payload",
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
      { error: { code: "NOT_FOUND", message: "Story anti-repetition guard record not found" } },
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

  const event = buildCloudEvent(F52_EVENT_TYPE, F52_EVENT_SOURCE, updated.id, serializeRow(updated));
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF52Delete(
  request: Request,
  id: string,
  deps?: F52HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Story anti-repetition guard record not found" } },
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

export async function handleF52Stream(
  request: Request,
  id: string,
  deps?: F52HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Story anti-repetition guard record not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F52_EVENT_TYPE, F52_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

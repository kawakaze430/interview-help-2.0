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
  type LoopNarrativeSessionRow,
  PrismaLoopNarrativeSessionRepository,
} from "@/lib/prod/batch09-repositories";

export const F45_FEATURE_CODE = "R06-F45";
export const F45_EVENT_TYPE = "com.vitatalent.r06.multi_round_loop_narrative_threader.v1";
export const F45_EVENT_SOURCE = "/api/v2/prod/loop-narrative";
export const F45_JACCARD_OVERLAP_THRESHOLD = 0.6;
const F45_GENESIS_CHECKSUM = "0".repeat(64);
const F45_SLA_MS = 500;

const READ_ROLES: readonly ProdRole[] = ["owner", "admin", "member", "viewer"];
const WRITE_ROLES: readonly ProdRole[] = ["owner", "admin"];

const STOP_WORDS = new Set([
  "the",
  "and",
  "for",
  "with",
  "that",
  "this",
  "from",
  "into",
  "was",
  "were",
  "are",
  "our",
  "have",
  "has",
  "had",
  "but",
  "not",
  "all",
  "can",
  "will",
  "about",
  "across",
]);

const DEFAULT_FRESH_STORY_BANK = [
  {
    storyId: "star-cross-team-incident",
    storySummary:
      "Led cross-team postmortem after payment queue outage and introduced automated canary rollbacks",
    tags: ["reliability", "ownership"],
  },
  {
    storyId: "star-mentorship-scale",
    storySummary:
      "Mentored four new engineers through onboarding and cut pull request cycle time via design reviews",
    tags: ["leadership", "mentorship"],
  },
  {
    storyId: "star-ambiguity-product-launch",
    storySummary:
      "Aligned product and security stakeholders on phased enterprise launch under tight regulatory deadlines",
    tags: ["ambiguity", "execution"],
  },
];

export const LoopRoundEntrySchema = z.object({
  roundNumber: z.number().int().min(1).max(5),
  interviewerName: z.string().trim().min(1).max(120),
  storyId: z.string().trim().min(1).max(96),
  storySummary: z.string().trim().min(5).max(1000),
  metricsUsed: z.array(z.string().trim().min(1).max(120)).max(20).default([]),
});

export const StoryBankCandidateSchema = z.object({
  storyId: z.string().trim().min(1).max(96),
  storySummary: z.string().trim().min(5).max(1000),
  tags: z.array(z.string().trim().min(1).max(64)).max(10).default([]),
});

export const CreateLoopNarrativeSchema = z.object({
  loopKey: z
    .string()
    .trim()
    .min(3)
    .max(96)
    .regex(/^[a-z0-9._-]+$/i, "loopKey must be alphanumeric with ._-"),
  rounds: z.array(LoopRoundEntrySchema).min(1).max(25),
  candidateStoryBank: z.array(StoryBankCandidateSchema).max(50).default([]),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export const PatchLoopNarrativeSchema = z.object({
  expectedVersion: z.number().int().min(1),
  status: z.enum(["ANALYZED", "WARNED", "LOCKED", "DEGRADED_FALLBACK"]).optional(),
  rounds: z.array(LoopRoundEntrySchema).min(1).max(25).optional(),
  candidateStoryBank: z.array(StoryBankCandidateSchema).max(50).optional(),
});

export type LoopRoundEntry = z.infer<typeof LoopRoundEntrySchema>;
export type StoryBankCandidate = z.infer<typeof StoryBankCandidateSchema>;
export type CreateLoopNarrativeInput = z.infer<typeof CreateLoopNarrativeSchema>;

export interface DuplicateStoryWarning {
  readonly roundA: number;
  readonly interviewerA: string;
  readonly storyIdA: string;
  readonly roundB: number;
  readonly interviewerB: string;
  readonly storyIdB: string;
  readonly reason: "EXACT_STORY_ID" | "SEMANTIC_JACCARD_OVERLAP";
  readonly jaccardScore: number;
  readonly message: string;
}

export interface FreshStorySuggestion {
  readonly storyId: string;
  readonly storySummary: string;
  readonly tags: readonly string[];
  readonly maxOverlapWithUsed: number;
}

export interface LoopNarrativeAnalysisResult {
  readonly loopKey: string;
  readonly totalEntries: number;
  readonly roundsCovered: readonly number[];
  readonly uniqueStoriesUsed: number;
  readonly duplicateWarnings: readonly DuplicateStoryWarning[];
  readonly duplicateWarningCnt: number;
  readonly reusedMetrics: readonly string[];
  readonly suggestedFreshStories: readonly FreshStorySuggestion[];
  readonly analysisLatencyMs: number;
  readonly slaMet: boolean;
  readonly degradedFallbackUsed: boolean;
}

export interface F45HandlerDeps {
  readonly repo?: FeatureStateRepository<
    LoopNarrativeSessionRow,
    { readonly loopKey: string; readonly duplicateWarningCnt: number }
  >;
  readonly usageLedger?: ProdUsageLedgerRepository;
  readonly authDeps?: ProdAuthDeps;
  readonly resilience?: TenantResilienceController;
  readonly hmacKey?: Uint8Array;
}

const defaultResilience = new TenantResilienceController(5, 30_000, 15_000, 60, 2);

export function tokenizeNarrative(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((token) => token.length >= 2 && !STOP_WORDS.has(token));
  return new Set(tokens);
}

export function computeTokenJaccard(a: ReadonlySet<string>, b: ReadonlySet<string>): number {
  if (a.size === 0 && b.size === 0) return 0;
  let intersection = 0;
  for (const token of a) {
    if (b.has(token)) intersection += 1;
  }
  const union = a.size + b.size - intersection;
  if (union === 0) return 0;
  return Number((intersection / union).toFixed(4));
}

export function analyzeLoopNarrative(
  input: Pick<CreateLoopNarrativeInput, "loopKey" | "rounds" | "candidateStoryBank">,
  degraded: boolean,
): LoopNarrativeAnalysisResult {
  const start = performance.now();
  const sortedRounds = [...input.rounds].sort(
    (a, b) => a.roundNumber - b.roundNumber || a.storyId.localeCompare(b.storyId),
  );
  const tokenized = sortedRounds.map((entry) => tokenizeNarrative(entry.storySummary));

  const duplicateWarnings: DuplicateStoryWarning[] = [];
  for (let i = 0; i < sortedRounds.length; i += 1) {
    const a = sortedRounds[i]!;
    for (let j = i + 1; j < sortedRounds.length; j += 1) {
      const b = sortedRounds[j]!;
      if (a.roundNumber === b.roundNumber) continue;

      const sameId = a.storyId.toLowerCase() === b.storyId.toLowerCase();
      if (sameId) {
        duplicateWarnings.push({
          roundA: a.roundNumber,
          interviewerA: a.interviewerName,
          storyIdA: a.storyId,
          roundB: b.roundNumber,
          interviewerB: b.interviewerName,
          storyIdB: b.storyId,
          reason: "EXACT_STORY_ID",
          jaccardScore: 1,
          message: `Story "${a.storyId}" repeated across round ${a.roundNumber} (${a.interviewerName}) and round ${b.roundNumber} (${b.interviewerName}).`,
        });
        continue;
      }

      if (!degraded) {
        const jaccardScore = computeTokenJaccard(tokenized[i]!, tokenized[j]!);
        if (jaccardScore >= F45_JACCARD_OVERLAP_THRESHOLD) {
          duplicateWarnings.push({
            roundA: a.roundNumber,
            interviewerA: a.interviewerName,
            storyIdA: a.storyId,
            roundB: b.roundNumber,
            interviewerB: b.interviewerName,
            storyIdB: b.storyId,
            reason: "SEMANTIC_JACCARD_OVERLAP",
            jaccardScore,
            message: `Stories "${a.storyId}" (round ${a.roundNumber}) and "${b.storyId}" (round ${b.roundNumber}) have high semantic overlap (${jaccardScore}).`,
          });
        }
      }
    }
  }

  const usedStoryIds = new Set(sortedRounds.map((entry) => entry.storyId.toLowerCase()));
  const roundsCovered = Array.from(new Set(sortedRounds.map((entry) => entry.roundNumber))).sort(
    (a, b) => a - b,
  );

  const metricRounds = new Map<string, Set<number>>();
  for (const entry of sortedRounds) {
    for (const metric of entry.metricsUsed) {
      const normalized = metric.trim().toLowerCase();
      if (!normalized) continue;
      let seen = metricRounds.get(normalized);
      if (!seen) {
        seen = new Set<number>();
        metricRounds.set(normalized, seen);
      }
      seen.add(entry.roundNumber);
    }
  }
  const reusedMetrics = Array.from(metricRounds.entries())
    .filter(([, rounds]) => rounds.size > 1)
    .map(([metric]) => metric)
    .sort();

  const candidatePool: readonly StoryBankCandidate[] =
    input.candidateStoryBank.length > 0 ? input.candidateStoryBank : [...DEFAULT_FRESH_STORY_BANK];

  const suggestedFreshStories: FreshStorySuggestion[] = [];
  for (const candidate of candidatePool) {
    if (usedStoryIds.has(candidate.storyId.toLowerCase())) continue;
    let maxOverlapWithUsed = 0;
    if (!degraded) {
      const candidateTokens = tokenizeNarrative(candidate.storySummary);
      for (const usedTokens of tokenized) {
        const overlap = computeTokenJaccard(candidateTokens, usedTokens);
        if (overlap > maxOverlapWithUsed) {
          maxOverlapWithUsed = overlap;
        }
      }
      if (maxOverlapWithUsed >= F45_JACCARD_OVERLAP_THRESHOLD) continue;
    }
    suggestedFreshStories.push({
      storyId: candidate.storyId,
      storySummary: candidate.storySummary,
      tags: candidate.tags,
      maxOverlapWithUsed,
    });
    if (suggestedFreshStories.length >= 3) break;
  }

  const analysisLatencyMs = Number((performance.now() - start).toFixed(3));
  return {
    loopKey: input.loopKey,
    totalEntries: sortedRounds.length,
    roundsCovered,
    uniqueStoriesUsed: usedStoryIds.size,
    duplicateWarnings,
    duplicateWarningCnt: duplicateWarnings.length,
    reusedMetrics,
    suggestedFreshStories,
    analysisLatencyMs,
    slaMet: analysisLatencyMs < F45_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

function getRepo(deps?: F45HandlerDeps) {
  return deps?.repo ?? new PrismaLoopNarrativeSessionRepository();
}

function getLedger(deps?: F45HandlerDeps) {
  return deps?.usageLedger ?? new PrismaUsageLedgerRepository();
}

function getResilience(deps?: F45HandlerDeps) {
  return deps?.resilience ?? defaultResilience;
}

function serializeRow(row: LoopNarrativeSessionRow) {
  return {
    id: row.id,
    tenantId: row.tenantId,
    actorId: row.actorId,
    status: row.status,
    version: row.version,
    loopKey: row.loopKey,
    duplicateWarningCnt: row.duplicateWarningCnt,
    result: row.resultJson,
    auditChecksum: row.auditChecksum,
    degradedFallbackUsed: row.degradedFallbackUsed,
    createdAt: row.createdAt.toISOString(),
    updatedAt: row.updatedAt.toISOString(),
  };
}

export async function handleF45List(
  request: Request,
  deps?: F45HandlerDeps,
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
    getLedger(deps).sumUsage(auth.principal.tenantId, F45_FEATURE_CODE),
  ]);

  return jsonNoStore(
    {
      feature: F45_FEATURE_CODE,
      degraded: resilience.isDegraded(auth.principal.tenantId),
      usageUnitsTotal,
      items: items.map(serializeRow),
      count: items.length,
      latencyMs: Number((performance.now() - startMs).toFixed(2)),
    },
    200,
  );
}

export async function handleF45Create(
  request: Request,
  deps?: F45HandlerDeps,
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
          message: "Tenant rate limit exceeded for loop narrative threading",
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

  const parsed = CreateLoopNarrativeSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid loop narrative payload",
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
        { error: { code: "NOT_FOUND", message: "Deleted loop narrative session cannot be resurrected" } },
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
      F45_EVENT_TYPE,
      F45_EVENT_SOURCE,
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

  const result = analyzeLoopNarrative(parsed.data, degraded);
  const status = degraded
    ? "DEGRADED_FALLBACK"
    : result.duplicateWarningCnt > 0
      ? "WARNED"
      : "ANALYZED";
  const auditChecksum = computeChainedAuditChecksum(
    F45_GENESIS_CHECKSUM,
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
    loopKey: parsed.data.loopKey,
    duplicateWarningCnt: result.duplicateWarningCnt,
    payloadJson: parsed.data as unknown as Prisma.InputJsonValue,
    resultJson: result as unknown as Prisma.InputJsonValue,
    auditChecksum,
    degradedFallbackUsed: degraded,
  });

  await getLedger(deps).recordUsage({
    tenantId: auth.principal.tenantId,
    featureCode: F45_FEATURE_CODE,
    resourceId: created.id,
    actorId: auth.principal.actorId,
    unitsConsumed: Math.max(1, parsed.data.rounds.length),
  });

  const event = buildCloudEvent(
    F45_EVENT_TYPE,
    F45_EVENT_SOURCE,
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

export async function handleF45Get(
  request: Request,
  id: string,
  deps?: F45HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Loop narrative session not found" } },
      404,
    );
  }
  return jsonNoStore(
    { ...serializeRow(row), latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF45Patch(
  request: Request,
  id: string,
  deps?: F45HandlerDeps,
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

  const parsed = PatchLoopNarrativeSchema.safeParse(body);
  if (!parsed.success) {
    return jsonNoStore(
      {
        error: {
          code: "VALIDATION_ERROR",
          message: "Invalid loop narrative patch payload",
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
      { error: { code: "NOT_FOUND", message: "Loop narrative session not found" } },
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

  const existingPayload = existing.payloadJson as unknown as CreateLoopNarrativeInput;
  const shouldReanalyze =
    parsed.data.rounds !== undefined || parsed.data.candidateStoryBank !== undefined;
  const nextPayload = shouldReanalyze
    ? {
        ...existingPayload,
        ...(parsed.data.rounds !== undefined ? { rounds: parsed.data.rounds } : {}),
        ...(parsed.data.candidateStoryBank !== undefined
          ? { candidateStoryBank: parsed.data.candidateStoryBank }
          : {}),
      }
    : existingPayload;

  const nextPayloadHash = shouldReanalyze ? computePayloadHash(nextPayload) : existing.payloadHash;
  const nextResult = shouldReanalyze
    ? analyzeLoopNarrative(nextPayload, existing.degradedFallbackUsed)
    : (existing.resultJson as unknown as LoopNarrativeAnalysisResult);
  const nextWarningCnt = shouldReanalyze
    ? nextResult.duplicateWarningCnt
    : existing.duplicateWarningCnt;
  const nextStatus =
    parsed.data.status ??
    (shouldReanalyze
      ? existing.degradedFallbackUsed
        ? "DEGRADED_FALLBACK"
        : nextWarningCnt > 0
          ? "WARNED"
          : "ANALYZED"
      : existing.status);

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
    duplicateWarningCnt: nextWarningCnt,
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

  const event = buildCloudEvent(
    F45_EVENT_TYPE,
    F45_EVENT_SOURCE,
    updated.id,
    serializeRow(updated),
  );
  return jsonNoStore(
    { ...serializeRow(updated), event, latencyMs: Number((performance.now() - startMs).toFixed(2)) },
    200,
  );
}

export async function handleF45Delete(
  request: Request,
  id: string,
  deps?: F45HandlerDeps,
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
      { error: { code: "NOT_FOUND", message: "Loop narrative session not found" } },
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

export async function handleF45Stream(
  request: Request,
  id: string,
  deps?: F45HandlerDeps,
): Promise<NextResponse> {
  const auth = await authenticateAndAuthorize(request, {
    requiredRoles: READ_ROLES,
    deps: deps?.authDeps,
  });
  if (!auth.ok) return auth.response;

  const row = await getRepo(deps).findById(auth.principal.tenantId, id);
  if (!row) {
    return jsonNoStore(
      { error: { code: "NOT_FOUND", message: "Loop narrative session not found" } },
      404,
    );
  }

  const event = buildCloudEvent(F45_EVENT_TYPE, F45_EVENT_SOURCE, row.id, serializeRow(row));
  return createSseResponse([event]) as unknown as NextResponse;
}

import "server-only";

import { z } from "zod";
import { prisma } from "@/lib/prisma";
import { PrismaLoopNarrativeSessionRepository, type LoopNarrativeSessionRow } from "./batch09-repositories";
import { practice } from "./practice";

export const F45_FEATURE_CODE = "R06-F45";
export const F45_EVENT_TYPE = "com.vitatalent.r06.multi_round_loop_narrative_threader.v1";
export const F45_EVENT_SOURCE = "/api/v2/prod/loop-narrative";
export const F45_JACCARD_OVERLAP_THRESHOLD = 0.6;
const F45_SLA_MS = 500;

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

export const CreateLoopNarrativeSchema = z.strictObject({
  loopKey: z
    .string()
    .trim()
    .min(3)
    .max(96)
    .regex(/^[a-z0-9._-]+$/i, "loopKey must be alphanumeric with ._-"),
  rounds: z.array(LoopRoundEntrySchema).min(1).max(25),
  reuseReason: z.string().trim().max(500).optional(),
  candidateStoryBank: z.array(StoryBankCandidateSchema).max(50).default([]),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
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

type PriorReview = {
  version: number;
  duplicateCount: number;
  reusedMetrics: number;
  reason: string;
};

export interface LoopNarrativeAnalysisResult {
  readonly history?: readonly PriorReview[];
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

export function tokenizeNarrative(text: string): Set<string> {
  const tokens = text
    .toLowerCase()
    .normalize("NFKC").split(/[^\p{L}\p{N}]+/u)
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

      const sameId = a.storyId.normalize("NFKC").toLowerCase() === b.storyId.normalize("NFKC").toLowerCase();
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

  const candidatePool = input.candidateStoryBank;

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

const handlers = practice<LoopNarrativeSessionRow, { readonly loopKey: string; readonly duplicateWarningCnt: number }, z.infer<typeof CreateLoopNarrativeSchema>>({
  feature: F45_FEATURE_CODE,
  source: F45_EVENT_SOURCE,
  event: F45_EVENT_TYPE,
  schema: CreateLoopNarrativeSchema,
  states: ["LOCKED", "ANALYZED"],
  roles: ["owner", "admin"],
  repo: new PrismaLoopNarrativeSessionRepository(),
  history: (scope, take, before) => prisma.prodLoopNarrativeSession.findMany({
    where: { ...scope, deletedAt: null, ...(before ? { id: { lt: before } } : {}) },
    orderBy: { id: "desc" }, take,
  }),
  project(input, degraded, previous) {
    const prior = previous?.resultJson as LoopNarrativeAnalysisResult | undefined;
    const history = prior && previous ? [...(prior.history ?? []), {
      version: previous.version,
      duplicateCount: prior.duplicateWarningCnt,
      reusedMetrics: prior.reusedMetrics.length,
      reason: (previous.payloadJson as CreateLoopNarrativeInput).reuseReason ?? "",
    }].slice(-25) : [];
    const result = { ...analyzeLoopNarrative(input, degraded), history };
    const status = degraded
      ? "DEGRADED_FALLBACK"
      : result.duplicateWarningCnt > 0
        ? "WARNED"
        : "ANALYZED";
    return { result, status, units: Math.max(1, input.rounds.length), fields: {
      loopKey: input.loopKey,
      duplicateWarningCnt: result.duplicateWarningCnt,
    } };
  },
});

export const {
  list: handleF45List, create: handleF45Create, get: handleF45Get,
  patch: handleF45Patch, archive: handleF45Delete, stream: handleF45Stream,
} = handlers;

import "server-only";

import { z } from "zod";
import { sha256Hex } from "./batch01-kernel";
import { prisma } from "@/lib/prisma";
import { PrismaAsyncVideoBoothRepository, type AsyncVideoBoothRow } from "./batch15-repositories";
import { practice } from "./practice";

export const F73_FEATURE_CODE = "R06-F73";
export const F73_EVENT_TYPE = "com.vitatalent.r06.async_one_way_video_screen_booth.v1";
export const F73_EVENT_SOURCE = "/api/v2/prod/async-video-booth";

const FILLER_WORDS = new Set(["um", "uh", "like", "basically", "actually", "literally", "just"]);
const STRUCTURE_MARKERS = [
  "situation",
  "context",
  "task",
  "goal",
  "action",
  "built",
  "led",
  "implemented",
  "designed",
  "result",
  "outcome",
  "finally",
  "first",
  "then",
];
const IMPACT_REGEX = /\b\d+(?:\.\d+)?%|\$\d+(?:[.,]\d+)?[kmb]?|\b\d+x\b|\b\d+(?:\.\d+)?\s*(?:ms|s|sec|min|hr|days?|weeks?|users?|requests?)\b/gi;

export const CreateAsyncVideoBoothSchema = z.strictObject({
  promptText: z.string().trim().min(5).max(1000),
  prepSeconds: z.number().int().min(10).max(120).default(30),
  recordSeconds: z.number().int().min(30).max(300).default(120),
  singleTakeEnforced: z.literal(true),
  actualDurationSec: z.number().min(1).max(360),
  transcript: z.string().trim().min(10).max(8000),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export type CreateAsyncVideoBoothInput = z.infer<typeof CreateAsyncVideoBoothSchema>;

export interface PlaybackRubricBreakdown {
  readonly clarityScorePct: number;
  readonly pacingScorePct: number;
  readonly structureScorePct: number;
  readonly impactScorePct: number;
  readonly wordsCount: number;
  readonly wordsPerMinute: number;
  readonly fillerWordCount: number;
  readonly quantifiedMetricCount: number;
}

export interface AsyncVideoBoothResult {
  readonly promptText: string;
  readonly prepSeconds: number;
  readonly recordSeconds: number;
  readonly singleTakeEnforced: true;
  readonly actualDurationSec: number;
  readonly withinTimeLimit: boolean;
  readonly rubricScorePct: number;
  readonly rubric: PlaybackRubricBreakdown;
  readonly playbackRubricDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function evaluateAsyncVideoBooth(
  input: CreateAsyncVideoBoothInput,
  degraded: boolean,
): AsyncVideoBoothResult {
  const withinTimeLimit = input.actualDurationSec <= input.recordSeconds;
  const rawTokens = input.transcript
    .toLowerCase()
    .split(/[^\p{L}\p{M}\p{N}%$]+/u)
    .filter((t) => t.length > 0);
  const wordsCount = rawTokens.length;
  const durationMin = Math.max(input.actualDurationSec / 60, 1 / 60);
  const wordsPerMinute = Math.round(wordsCount / durationMin);

  let fillerWordCount = 0;
  for (const token of rawTokens) {
    if (FILLER_WORDS.has(token)) fillerWordCount += 1;
  }

  const lowerTranscript = input.transcript.toLowerCase();
  const structureHits = STRUCTURE_MARKERS.filter((m) => lowerTranscript.includes(m)).length;
  const impactMatches = input.transcript.match(IMPACT_REGEX) ?? [];
  const quantifiedMetricCount = impactMatches.length;

  const fillerRatio = wordsCount > 0 ? fillerWordCount / wordsCount : 0;
  const clarityScorePct = clampPct(96 - fillerRatio * 200);

  let pacingScorePct = 100;
  if (wordsPerMinute < 115) {
    pacingScorePct = clampPct(100 - (115 - wordsPerMinute) * 0.8);
  } else if (wordsPerMinute > 165) {
    pacingScorePct = clampPct(100 - (wordsPerMinute - 165) * 0.9);
  }
  if (!withinTimeLimit) {
    pacingScorePct = clampPct(pacingScorePct - 20);
  }

  const structureScorePct = clampPct(40 + Math.min(structureHits, 4) * 15);
  const impactScorePct = clampPct(35 + Math.min(quantifiedMetricCount, 4) * 16.25);

  const weighted =
    clarityScorePct * 0.25 +
    pacingScorePct * 0.25 +
    structureScorePct * 0.25 +
    impactScorePct * 0.25;
  const rubricScorePct = degraded ? Math.min(clampPct(weighted), 70) : clampPct(weighted);

  const rubric: PlaybackRubricBreakdown = {
    clarityScorePct,
    pacingScorePct,
    structureScorePct,
    impactScorePct,
    wordsCount,
    wordsPerMinute,
    fillerWordCount,
    quantifiedMetricCount,
  };

  const playbackRubricDigestSha256 = sha256Hex(
    [
      input.promptText,
      String(input.prepSeconds),
      String(input.recordSeconds),
      String(input.actualDurationSec),
      String(withinTimeLimit),
      String(rubricScorePct),
      String(clarityScorePct),
      String(pacingScorePct),
      String(structureScorePct),
      String(impactScorePct),
      degraded ? "degraded" : "live",
    ].join("|"),
  );

  return {
    promptText: input.promptText,
    prepSeconds: input.prepSeconds,
    recordSeconds: input.recordSeconds,
    singleTakeEnforced: true,
    actualDurationSec: input.actualDurationSec,
    withinTimeLimit,
    rubricScorePct,
    rubric,
    playbackRubricDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

const handlers = practice<AsyncVideoBoothRow, {
      readonly prepSeconds: number;
      readonly recordSeconds: number;
      readonly rubricScorePct: number;
    }, z.infer<typeof CreateAsyncVideoBoothSchema>>({
  feature: F73_FEATURE_CODE,
  source: F73_EVENT_SOURCE,
  event: F73_EVENT_TYPE,
  schema: CreateAsyncVideoBoothSchema,
  states: ["REVIEWED"],
  roles: ["owner", "admin", "member"],
  repo: new PrismaAsyncVideoBoothRepository(),
  history: (scope, take, before) => prisma.prodAsyncVideoBooth.findMany({
    where: { ...scope, deletedAt: null, ...(before ? { id: { lt: before } } : {}) },
    orderBy: { id: "desc" }, take,
  }),
  project(input, degraded) {
    const result = evaluateAsyncVideoBooth(input, degraded);
    const status = degraded
      ? "DEGRADED_FALLBACK"
      : result.withinTimeLimit
        ? "RECORDED"
        : "TIME_LIMIT_EXCEEDED";
    return { result, status, units: 1, fields: {
      prepSeconds: result.prepSeconds,
      recordSeconds: result.recordSeconds,
      rubricScorePct: result.rubricScorePct,
    } };
  },
});

export const {
  list: handleF73List, create: handleF73Create, get: handleF73Get,
  patch: handleF73Patch, archive: handleF73Delete, stream: handleF73Stream,
} = handlers;

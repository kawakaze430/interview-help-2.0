import "server-only";

import { z } from "zod";
import { sha256Hex } from "./batch01-kernel";
import { prisma } from "@/lib/prisma";
import { PrismaExecAmbiguityDrillRepository, type ExecAmbiguityDrillRow } from "./batch11-repositories";
import { practice } from "./practice";

export const F53_FEATURE_CODE = "R06-F53";
export const F53_EVENT_TYPE = "com.vitatalent.r06.staff_exec_ambiguity_probe_drills.v1";
export const F53_EVENT_SOURCE = "/api/v2/prod/exec-ambiguity-drill";
export const F53_DEGRADED_SLA_MS = 500;

export const LevelBandSchema = z.enum(["L6_STAFF", "L7_PRINCIPAL", "DIRECTOR", "VP"]);
export type LevelBand = z.infer<typeof LevelBandSchema>;

const submission = z.strictObject({
  levelBand: LevelBandSchema,
  promptText: z.string().trim().min(10).max(2000),
  clarifyingQuestions: z.array(z.string().trim().min(5).max(400)).max(20).default([]),
  proposedStrategy: z.string().trim().min(10).max(4000),
  turns: z.array(z.strictObject({ probe: z.string().trim().min(5).max(400), answer: z.string().trim().min(10).max(1200) })).max(6).optional(),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export type CreateExecAmbiguityDrillInput = z.infer<typeof submission>;

// A persisted interview is a replayable path. Editing an answer invalidates later branches.
export const CreateExecAmbiguityDrillSchema = submission.superRefine((input, ctx) => {
  const turns = input.turns ?? [];
  for (const [i, turn] of turns.entries()) {
    const prefix = { ...input, turns: turns.slice(0, i) };
    const valid = evaluateExecAmbiguityDrill(prefix, false, 0).followUpProbes;
    if (!valid.includes(turn.probe) && !evaluateExecAmbiguityDrill(prefix, true, 0).followUpProbes.includes(turn.probe)) {
      ctx.addIssue({ code: "custom", path: ["turns", i, "probe"], message: "Choose a current follow-up or restart this interview." });
      break;
    }
    if (turns.slice(0, i).some(t => t.answer.toLowerCase() === turn.answer.toLowerCase())) {
      ctx.addIssue({ code: "custom", path: ["turns", i, "answer"], message: "Address the new follow-up with a distinct answer." });
    }
  }
});

export interface ExecAmbiguityDrillResult {
  readonly phase: "CLARIFY" | "DEFEND" | "REVIEW";
  readonly completedTurns: number;
  readonly coaching: string;
  readonly rubricVersion: "exec-1";
  readonly evidence: { scope: string[]; alternatives: string[]; alignment: string[] };
  readonly levelBand: LevelBand;
  readonly promptText: string;
  readonly clarifyingQuestionsCount: number;
  readonly jumpedToSolution: boolean;
  readonly scopingScorePct: number;
  readonly tradeoffScorePct: number;
  readonly alignmentScorePct: number;
  readonly overallScorePct: number;
  readonly followUpProbes: readonly string[];
  readonly rubricChecksumSha256: string;
  readonly degradedSlaMs: number;
  readonly degradedWithinSla: boolean;
  readonly degradedFallbackUsed: boolean;
}

const SCOPING_KEYWORDS: readonly string[] = [
  "scope",
  "constraint",
  "metric",
  "success",
  "goal",
  "kpi",
  "sla",
  "timeline",
  "deadline",
  "budget",
  "non-goal",
  "out of scope",
  "assumption",
  "baseline",
];

const TRADEOFF_KEYWORDS: readonly string[] = [
  "trade-off",
  "tradeoff",
  "cost",
  "risk",
  "alternative",
  "option",
  "latency",
  "reliability",
  "debt",
  "buy vs build",
  "defer",
  "mitigate",
  "reversible",
  "blast radius",
];

const ALIGNMENT_KEYWORDS: readonly string[] = [
  "stakeholder",
  "align",
  "org",
  "team",
  "ownership",
  "charter",
  "executive",
  "vp",
  "finance",
  "legal",
  "customer",
  "communication",
  "decision",
  "raci",
  "roadmap",
];

const LEVEL_WEIGHTS: Record<
  LevelBand,
  { readonly scoping: number; readonly tradeoff: number; readonly alignment: number }
> = {
  L6_STAFF: { scoping: 0.4, tradeoff: 0.35, alignment: 0.25 },
  L7_PRINCIPAL: { scoping: 0.35, tradeoff: 0.35, alignment: 0.3 },
  DIRECTOR: { scoping: 0.3, tradeoff: 0.3, alignment: 0.4 },
  VP: { scoping: 0.25, tradeoff: 0.3, alignment: 0.45 },
};

const audience: Record<LevelBand, string> = {
  L6_STAFF: "your implementation team",
  L7_PRINCIPAL: "the leads of two dependent systems",
  DIRECTOR: "the directors sharing the quarterly budget",
  VP: "the executive committee funding the portfolio",
};

function challenge(input: CreateExecAmbiguityDrillInput, answer: string) {
  const group = audience[input.levelBand];
  if (/\b(?:budget|cost|spend|funding)\b/i.test(answer)) return "If funding falls by 20%, which commitment would you renegotiate with " + group + "?";
  if (/\b(?:pilot|test|trial|experiment)\b/i.test(answer)) return "What result would convince " + group + " to stop your experiment?";
  if (/\b(?:deadline|launch|quarter)\b/i.test(answer)) return "Which deliverable would you cut first if " + group + " cannot move the date?";
  return "What evidence would persuade " + group + " to reverse this decision?";
}

function evidence(text: string, keywords: readonly string[]) {
  return text.split(/(?<=[.!?])\s+|\n/).filter(line =>
    keywords.some(word => new RegExp("\\b" + word + "s?\\b", "i").test(line)),
  ).slice(0, 3);
}

function countKeywordHits(text: string, keywords: readonly string[]): number {
  return keywords.filter(word => new RegExp("\\b" + word + "s?\\b", "i").test(text)).length;
}

function clampPct(value: number): number {
  return Math.max(0, Math.min(100, Math.round(value)));
}

export function evaluateExecAmbiguityDrill(
  input: CreateExecAmbiguityDrillInput,
  degraded: boolean,
  elapsedMs: number,
): ExecAmbiguityDrillResult {
  const questions = degraded
    ? input.clarifyingQuestions.slice(0, 5)
    : input.clarifyingQuestions;
  const distinct = [...new Set(questions.map(q => q.trim().toLowerCase()))];
  const questionText = distinct.join(" ");
  const strategyText = [input.proposedStrategy, ...(input.turns ?? []).map(turn => turn.answer)].join("\n");
  const combinedText = `${questionText} ${strategyText}`;

  const qCount = distinct.length;
  const strongQuestionBonus = Math.min(35, qCount * 10);
  const jumpedToSolution = qCount === 0;
  const solutionJumpPenalty = jumpedToSolution ? 20 : qCount === 1 ? 8 : 0;

  const qScopingHits = countKeywordHits(questionText, SCOPING_KEYWORDS);
  const sScopingHits = countKeywordHits(strategyText, SCOPING_KEYWORDS);
  const tradeoffHits = countKeywordHits(combinedText, TRADEOFF_KEYWORDS);
  const alignmentHits = countKeywordHits(combinedText, ALIGNMENT_KEYWORDS);

  const scopingScorePct = clampPct(
    25 + strongQuestionBonus + qScopingHits * 8 + sScopingHits * 5 - solutionJumpPenalty,
  );
  const tradeoffScorePct = clampPct(
    20 + tradeoffHits * 11 + (qCount >= 2 ? 12 : 0) - (jumpedToSolution ? 10 : 0),
  );
  const alignmentScorePct = clampPct(
    20 + alignmentHits * 11 + (qCount >= 2 ? 10 : 0) - (jumpedToSolution ? 10 : 0),
  );

  const weights = LEVEL_WEIGHTS[input.levelBand];
  const overallScorePct = clampPct(
    scopingScorePct * weights.scoping +
      tradeoffScorePct * weights.tradeoff +
      alignmentScorePct * weights.alignment,
  );

  const followUpProbes: string[] = [];
  if (jumpedToSolution) {
    followUpProbes.push(
      "Which 2-3 clarifying questions would you ask to bound constraints and success metrics before proposing a solution?",
    );
  }
  if (scopingScorePct < 75) {
    followUpProbes.push(
      "What explicit non-goals, baseline metrics, and deadline constraints define v1 success vs. v2 deferral?",
    );
  }
  if (tradeoffScorePct < 75) {
    followUpProbes.push(
      "Which alternative did you reject, what is the blast radius if your assumption fails, and is this decision reversible?",
    );
  }
  if (alignmentScorePct < 75) {
    followUpProbes.push(
      `At the ${input.levelBand} level, how will you resolve conflicting priorities across stakeholders and lock decision ownership?`,
    );
  }
  if (followUpProbes.length === 0) {
    followUpProbes.push(
      `How would your ${input.levelBand} roadmap shift if headcount were cut by 30% mid-quarter?`,
    );
  }

  const answered = new Set(input.turns?.map(turn => turn.probe));
  const turnCount = input.turns?.length ?? 0;
  const focused = challenge(input, input.turns?.at(-1)?.answer ?? input.proposedStrategy);
  if (!jumpedToSolution) followUpProbes.unshift(focused);
  const remaining = followUpProbes.filter(probe => !answered.has(probe));
  if (!remaining.length && answered.size < 6) {
    remaining.push("Round " + (answered.size + 1) + " · What evidence would make you reverse the decision under a tighter deadline?");
  }
  const effectiveProbes = answered.size >= 6 ? [] : degraded ? remaining.slice(0, 2) : remaining;
  const phase = turnCount >= 6 ? "REVIEW" : jumpedToSolution ? "CLARIFY" : "DEFEND";
  const coaching = jumpedToSolution ? "Ask about the decision boundaries before proposing a plan."
    : alignmentScorePct <= Math.min(scopingScorePct, tradeoffScorePct)
      ? "Identify who can approve or stop the plan with " + audience[input.levelBand] + "."
      : tradeoffScorePct < scopingScorePct ? "Compare the rejected alternative and the cost of reversing course."
        : "State a measurable goal, a deadline and what is outside scope.";
  const rubricChecksumSha256 = sha256Hex(
    [
      input.levelBand,
      String(scopingScorePct),
      String(tradeoffScorePct),
      String(alignmentScorePct),
      String(overallScorePct),
      String(qCount),
      JSON.stringify([input.promptText, distinct, input.proposedStrategy, input.turns ?? []]),
    ].join("|"),
  );

  return {
    phase, completedTurns: turnCount, coaching,
    rubricVersion: "exec-1",
    evidence: {
      scope: evidence(combinedText, SCOPING_KEYWORDS),
      alternatives: evidence(combinedText, TRADEOFF_KEYWORDS),
      alignment: evidence(combinedText, ALIGNMENT_KEYWORDS),
    },
    levelBand: input.levelBand,
    promptText: input.promptText,
    clarifyingQuestionsCount: qCount,
    jumpedToSolution,
    scopingScorePct,
    tradeoffScorePct,
    alignmentScorePct,
    overallScorePct,
    followUpProbes: effectiveProbes,
    rubricChecksumSha256,
    degradedSlaMs: F53_DEGRADED_SLA_MS,
    degradedWithinSla: elapsedMs < F53_DEGRADED_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

const handlers = practice<ExecAmbiguityDrillRow, { readonly levelBand: string; readonly overallScorePct: number }, z.infer<typeof CreateExecAmbiguityDrillSchema>>({
  feature: F53_FEATURE_CODE,
  source: F53_EVENT_SOURCE,
  event: F53_EVENT_TYPE,
  schema: CreateExecAmbiguityDrillSchema,
  states: ["REVIEWED"],
  roles: ["owner", "admin", "member"],
  repo: new PrismaExecAmbiguityDrillRepository(),
  history: (scope, take, before) => prisma.prodExecAmbiguityDrill.findMany({
    where: { ...scope, deletedAt: null, ...(before ? { id: { lt: before } } : {}) },
    orderBy: { id: "desc" }, take,
  }),
  project(input, degraded) {
    const started = performance.now();
    const scored = evaluateExecAmbiguityDrill(input, degraded, 0);
    const result = { ...scored, degradedWithinSla: performance.now() - started < F53_DEGRADED_SLA_MS };
    const status = degraded ? "DEGRADED_CACHE" : "EVALUATED";
    return { result, status, units: 1, fields: {
      levelBand: result.levelBand,
      overallScorePct: result.overallScorePct,
    } };
  },
});

export const {
  list: handleF53List, create: handleF53Create, get: handleF53Get,
  patch: handleF53Patch, archive: handleF53Delete, stream: handleF53Stream,
} = handlers;

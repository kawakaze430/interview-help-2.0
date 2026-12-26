import "server-only";

import { z } from "zod";
import { sha256Hex } from "./batch01-kernel";
import { prisma } from "@/lib/prisma";
import { PrismaRejectionAutopsyRepository, type RejectionAutopsyRow } from "./batch14-repositories";
import { practice } from "./practice";

export const F69_FEATURE_CODE = "R06-F69";
export const F69_EVENT_TYPE = "com.vitatalent.r06.failed_interview_root_cause_autopsy.v1";
export const F69_EVENT_SOURCE = "/api/v2/prod/rejection-autopsy";
const MIN_LINKED_GAPS = 3;

export const InterviewStageSchema = z.enum([
  "RECRUITER_SCREEN",
  "TECH_SCREEN",
  "SYSTEM_DESIGN",
  "ONSITE_LOOP",
  "HIRING_MANAGER",
  "FINAL_PANEL",
]);

export const CreateRejectionAutopsySchema = z.strictObject({
  companyName: z.string().trim().min(2).max(120),
  stageReached: InterviewStageSchema,
  rejectionFeedback: z.string().trim().min(10).max(4000),
  debriefNotes: z.array(z.string().trim().min(3).max(1000)).min(1).max(20),
  approved: z.array(z.string().trim().min(1).max(100)).max(6).optional(),
  interviewDateIso: z.string().datetime().optional(),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export type CreateRejectionAutopsyInput = z.infer<typeof CreateRejectionAutopsySchema>;
export type InterviewStage = z.infer<typeof InterviewStageSchema>;

export interface RootCauseGap {
  readonly excerpt: string | null;
  readonly gapId: string;
  readonly category: string;
  readonly severity: "HIGH" | "MEDIUM";
  readonly evidenceSource: "REJECTION_FEEDBACK" | "DEBRIEF_NOTES" | "STAGE_BASELINE";
  readonly summary: string;
}

export interface Sm2RecoveryDrill {
  readonly drillId: string;
  readonly gapCategory: string;
  readonly initialIntervalDays: number;
  readonly easeFactor: number;
  readonly repetitions: number;
  readonly drillPrompt: string;
}

export interface RejectionAutopsyResult {
  readonly companyName: string;
  readonly stageReached: InterviewStage;
  readonly linkedGapsCount: number;
  readonly recoveryDrillsCount: number;
  readonly gaps: readonly RootCauseGap[];
  readonly recoveryDrills: readonly Sm2RecoveryDrill[];
  readonly approvedDrills: readonly Sm2RecoveryDrill[];
  readonly autopsyDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

interface GapRule {
  readonly category: string;
  readonly keywords: RegExp;
  readonly severity: "HIGH" | "MEDIUM";
  readonly summary: string;
  readonly initialIntervalDays: number;
  readonly drillPrompt: string;
}

const GAP_RULES: readonly GapRule[] = [
  {
    category: "SYSTEM_DESIGN_SCALING",
    keywords: /\b(?:scal(?:e|ing|ability)|throughput|latency|partition(?:s|ing)?|sharding|cach(?:e|es|ing)|distributed)\b/i,
    severity: "HIGH",
    summary: "Insufficient depth on horizontal scaling, bottleneck isolation, and latency budgets.",
    initialIntervalDays: 1,
    drillPrompt:
      "Design a 100k RPS write path with explicit sharding keys, backpressure limits, and p99 latency targets in 15 minutes.",
  },
  {
    category: "METRIC_QUANTIFICATION",
    keywords: /\b(?:metrics?|impact|numbers?|quantif(?:y|ied|ication|ying)|kpis?|outcomes?|measurable|results?)\b/i,
    severity: "HIGH",
    summary: "Past project impact lacked quantified before/after metrics and business KPIs.",
    initialIntervalDays: 1,
    drillPrompt:
      "Rewrite 3 project stories with explicit baseline, target KPI, measurement method, and verified percentage delta.",
  },
  {
    category: "CONCURRENCY_EDGE_CASES",
    keywords: /\b(?:edge[ -]cases?|races?|concurrent|concurrency|deadlocks?|idempoten(?:cy|t|ce)|retr(?:y|ies)|failures?|consistency)\b/i,
    severity: "HIGH",
    summary: "Missed concurrency hazards, idempotency boundaries, or partial-failure edge cases.",
    initialIntervalDays: 2,
    drillPrompt:
      "Walk through a dual-write race condition and derive an idempotent recovery protocol with exact retry backoff bounds.",
  },
  {
    category: "BEHAVIORAL_STAR_DEPTH",
    keywords: /\b(?:star|conflicts?|ownership|leadership|stakeholders?|alignment|influence)\b/i,
    severity: "MEDIUM",
    summary: "Behavioral answers under-indexed on personal decision ownership and stakeholder trade-offs.",
    initialIntervalDays: 2,
    drillPrompt:
      "Record a 2-minute STAR answer focused solely on the decision you owned, the alternative you rejected, and the outcome.",
  },
  {
    category: "COMMUNICATION_CLARITY",
    keywords: /\b(?:clarity|rambl(?:e|ing|ed)|concise|structure(?:d)?|verbose|articulate|unclear)\b/i,
    severity: "MEDIUM",
    summary: "Responses lacked upfront framing and drifted before answering the core question.",
    initialIntervalDays: 1,
    drillPrompt:
      "Answer 3 technical prompts using the 30-second headline-first rule before expanding into supporting detail.",
  },
  {
    category: "API_DATA_MODELING",
    keywords: /\b(?:schemas?|databases?|index(?:es|ing)?|indices|sql|contracts?|apis?|pagination|normalization)\b/i,
    severity: "MEDIUM",
    summary: "Data-model schema choices and API contract evolution trade-offs needed sharper rigor.",
    initialIntervalDays: 3,
    drillPrompt:
      "Specify a versioned REST schema with composite indexes, cursor pagination, and zero-downtime migration steps.",
  },
];

const STAGE_BASELINES: Record<InterviewStage, readonly string[]> = {
  RECRUITER_SCREEN: ["METRIC_QUANTIFICATION", "COMMUNICATION_CLARITY", "BEHAVIORAL_STAR_DEPTH"],
  TECH_SCREEN: ["CONCURRENCY_EDGE_CASES", "COMMUNICATION_CLARITY", "API_DATA_MODELING"],
  SYSTEM_DESIGN: ["SYSTEM_DESIGN_SCALING", "API_DATA_MODELING", "CONCURRENCY_EDGE_CASES"],
  ONSITE_LOOP: ["SYSTEM_DESIGN_SCALING", "CONCURRENCY_EDGE_CASES", "BEHAVIORAL_STAR_DEPTH"],
  HIRING_MANAGER: ["BEHAVIORAL_STAR_DEPTH", "METRIC_QUANTIFICATION", "COMMUNICATION_CLARITY"],
  FINAL_PANEL: ["METRIC_QUANTIFICATION", "BEHAVIORAL_STAR_DEPTH", "SYSTEM_DESIGN_SCALING"],
};

function findRuleByCategory(category: string): GapRule {
  return GAP_RULES.find((r) => r.category === category) ?? GAP_RULES[0]!;
}

export function synthesizeRejectionAutopsy(
  input: CreateRejectionAutopsyInput,
  degraded: boolean,
): RejectionAutopsyResult {
  const sentences = (text: string) => text.split(/(?<=[.!?])\s+|[\r\n]+/).map(s => s.trim());
  const feedback = sentences(input.rejectionFeedback);
  const debrief = input.debriefNotes.flatMap(sentences);

  const gaps: RootCauseGap[] = [];
  const usedCategories = new Set<string>();

  if (!degraded) {
    for (const rule of GAP_RULES) {
      const employerQuote = feedback.find(sentence => rule.keywords.test(sentence));
      const excerpt = employerQuote ?? debrief.find(sentence => rule.keywords.test(sentence));
      if (!excerpt) continue;

      usedCategories.add(rule.category);
      gaps.push({
        gapId: `gap-${sha256Hex(`${input.companyName}|${rule.category}`).slice(0, 10)}`,
        category: rule.category,
        severity: rule.severity,
        excerpt,
        evidenceSource: employerQuote ? "REJECTION_FEEDBACK" : "DEBRIEF_NOTES",
        summary: rule.summary,
      });
    }
  }

  for (const fallbackCategory of STAGE_BASELINES[input.stageReached]) {
    if (gaps.length >= MIN_LINKED_GAPS) break;
    if (usedCategories.has(fallbackCategory)) continue;
    const rule = findRuleByCategory(fallbackCategory);
    usedCategories.add(rule.category);
    gaps.push({
      gapId: `gap-${sha256Hex(`${input.companyName}|${rule.category}|baseline`).slice(0, 10)}`,
      category: rule.category,
      severity: rule.severity,
      evidenceSource: "STAGE_BASELINE",
      excerpt: null,
      summary: rule.summary,
    });
  }

  const recoveryDrills: Sm2RecoveryDrill[] = gaps.map((gap, index) => {
    const rule = findRuleByCategory(gap.category);
    const drillHash = sha256Hex(`${input.companyName}|${gap.gapId}|${index}`).slice(0, 10);
    return {
      drillId: `sm2-${drillHash}`,
      gapCategory: gap.category,
      initialIntervalDays: degraded ? 1 : rule.initialIntervalDays,
      easeFactor: 2.5,
      repetitions: 0,
      drillPrompt: rule.drillPrompt,
    };
  });

  const autopsyDigestSha256 = sha256Hex(
    `${input.companyName}|${input.stageReached}|${gaps.map((g) => g.category).join(",")}|${recoveryDrills.map((d) => d.drillId).join(",")}`,
  );

  return {
    companyName: input.companyName,
    stageReached: input.stageReached,
    linkedGapsCount: gaps.length,
    recoveryDrillsCount: recoveryDrills.length,
    gaps,
    recoveryDrills,
    approvedDrills: recoveryDrills.filter(drill => input.approved?.includes(drill.drillId)),
    autopsyDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

const handlers = practice<RejectionAutopsyRow, { readonly linkedGapsCount: number; readonly recoveryDrillsCount: number }, z.infer<typeof CreateRejectionAutopsySchema>>({
  feature: F69_FEATURE_CODE,
  source: F69_EVENT_SOURCE,
  event: F69_EVENT_TYPE,
  schema: CreateRejectionAutopsySchema,
  states: ["REVIEWED"],
  roles: ["owner", "admin", "member"],
  repo: new PrismaRejectionAutopsyRepository(),
  history: (scope, take, before) => prisma.prodRejectionAutopsy.findMany({
    where: { ...scope, deletedAt: null, ...(before ? { id: { lt: before } } : {}) },
    orderBy: { id: "desc" }, take,
  }),
  project(input, degraded) {
    const result = synthesizeRejectionAutopsy(input, degraded);
    const status = degraded ? "DEGRADED_FALLBACK" : result.approvedDrills.length ? "DRILLS_ASSIGNED" : "REVIEW_PENDING";
    return { result, status, units: 1, fields: {
      linkedGapsCount: result.linkedGapsCount,
      recoveryDrillsCount: result.recoveryDrillsCount,
    } };
  },
});

export const {
  list: handleF69List, create: handleF69Create, get: handleF69Get,
  patch: handleF69Patch, archive: handleF69Delete, stream: handleF69Stream,
} = handlers;

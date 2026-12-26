import "server-only";

import { z } from "zod";
import { sha256Hex } from "./batch01-kernel";
import { prisma } from "@/lib/prisma";
import { PrismaPipelineLeveragePlanRepository, type PipelineLeveragePlanRow } from "./batch13-repositories";
import { practice } from "./practice";

export const F64_FEATURE_CODE = "R06-F64";
export const F64_EVENT_TYPE = "com.vitatalent.r06.pipeline_leverage_offer_deadline_planner.v1";
export const F64_EVENT_SOURCE = "/api/v2/prod/pipeline-leverage";
const DAY_MS = 86_400_000;

const ActiveLoopSchema = z.object({
  company: z.string().trim().min(2).max(120),
  sourceRevision: z.string().datetime().optional(),
  sourceId: z.string().trim().max(128).optional(),
  decision: z.enum(["UNDECIDED", "ASK_EARLIER", "REQUEST_EXTENSION", "KEEP_DATE"]).optional(),
  stage: z.enum(["SCREEN", "TECH", "ONSITE", "FINAL", "OFFER"]),
  expectedDecisionDateIso: z.string().datetime(),
  offerDeadlineDateIso: z.string().datetime().optional(),
  priorityRank: z.number().int().min(1).max(10).default(1),
});

export const CreatePipelineLeverageSchema = z.strictObject({
  targetAlignmentWeekIso: z.string().datetime(),
  loops: z.array(ActiveLoopSchema).min(2).max(12).refine(items =>
    new Set(items.map(item => item.company.toLowerCase())).size === items.length, "Use distinct company names.")
    .refine(items => items.every(item => !item.offerDeadlineDateIso ||
      Date.parse(item.offerDeadlineDateIso) >= Date.parse(item.expectedDecisionDateIso)), "An offer cannot expire before its own decision."),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export type CreatePipelineLeverageInput = z.infer<typeof CreatePipelineLeverageSchema>;

export interface LoopRecommendation {
  readonly company: string;
  readonly stage: string;
  readonly deltaDaysFromTarget: number;
  readonly action: "ACCELERATE" | "HOLD_PACE" | "EXTEND_DEADLINE";
  readonly rationale: string;
}

export interface DeadlineCollision {
  readonly earlierCompany: string;
  readonly laterCompany: string;
  readonly gapDays: number;
  readonly severity: "HIGH" | "MEDIUM";
}

export interface PipelineLeverageResult {
  readonly targetAlignmentWeekIso: string;
  readonly activeLoopsCount: number;
  readonly collisionCount: number;
  readonly collisions: readonly DeadlineCollision[];
  readonly recommendations: readonly LoopRecommendation[];
  readonly planDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

export function solvePipelineLeverage(
  input: CreatePipelineLeverageInput,
  degraded: boolean,
): PipelineLeverageResult {
  const targetMs = Date.parse(input.targetAlignmentWeekIso);
  const recommendations: LoopRecommendation[] = input.loops.map((loop) => {
    const decisionMs = Date.parse(loop.expectedDecisionDateIso);
    const deltaDays = Math.round((decisionMs - targetMs) / DAY_MS);

    let action: LoopRecommendation["action"] = "HOLD_PACE";
    let rationale = "Expected decision lands within the target alignment week.";
    if (deltaDays > 4) {
      action = "ACCELERATE";
      rationale = `Decision is ${deltaDays} days late; request earlier final-round slot.`;
    } else if (deltaDays < -3) {
      action = "EXTEND_DEADLINE";
      rationale = `Decision arrives ${Math.abs(deltaDays)} days early; ask recruiter for a brief extension.`;
    }

    return {
      company: loop.company,
      stage: loop.stage,
      deltaDaysFromTarget: deltaDays,
      action,
      rationale,
    };
  });

  const collisions: DeadlineCollision[] = [];
  for (let i = 0; i < input.loops.length; i += 1) {
    const a = input.loops[i]!;
    const aDeadlineMs = a.offerDeadlineDateIso ? Date.parse(a.offerDeadlineDateIso) : null;
    if (aDeadlineMs === null) continue;
    for (let j = 0; j < input.loops.length; j += 1) {
      if (i === j) continue;
      const b = input.loops[j]!;
      const bDecisionMs = Date.parse(b.expectedDecisionDateIso);
      if (bDecisionMs >= aDeadlineMs) {
        const gapDays = Math.ceil((bDecisionMs - aDeadlineMs) / DAY_MS);
        collisions.push({
          earlierCompany: a.company,
          laterCompany: b.company,
          gapDays,
          severity: gapDays >= 5 ? "HIGH" : "MEDIUM",
        });
      }
    }
  }

  const planDigestSha256 = sha256Hex(JSON.stringify([input.targetAlignmentWeekIso, input.loops, recommendations, collisions]));

  return {
    targetAlignmentWeekIso: input.targetAlignmentWeekIso,
    activeLoopsCount: input.loops.length,
    collisionCount: collisions.length,
    collisions,
    recommendations,
    planDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

const handlers = practice<PipelineLeveragePlanRow, { readonly activeLoopsCount: number; readonly collisionCount: number }, z.infer<typeof CreatePipelineLeverageSchema>>({
  feature: F64_FEATURE_CODE,
  source: F64_EVENT_SOURCE,
  event: F64_EVENT_TYPE,
  schema: CreatePipelineLeverageSchema,
  states: ["REVIEWED", "ADJUSTED"],
  roles: ["owner", "admin", "member"],
  repo: new PrismaPipelineLeveragePlanRepository(),
  history: (scope, take, before) => prisma.prodPipelineLeveragePlan.findMany({
    where: { ...scope, deletedAt: null, ...(before ? { id: { lt: before } } : {}) },
    orderBy: { id: "desc" }, take,
  }),
  project(input, degraded) {
    const result = solvePipelineLeverage(input, degraded);
    const status = degraded
      ? "DEGRADED_FALLBACK"
      : result.collisionCount > 0
        ? "COLLISION_ALERT"
        : "ALIGNED";
    return { result, status, units: 1, fields: {
      activeLoopsCount: result.activeLoopsCount,
      collisionCount: result.collisionCount,
    } };
  },
});

export const {
  list: handleF64List, create: handleF64Create, get: handleF64Get,
  patch: handleF64Patch, archive: handleF64Delete, stream: handleF64Stream,
} = handlers;

import "server-only";

import { z } from "zod";
import { sha256Hex } from "./batch01-kernel";
import { prisma } from "@/lib/prisma";
import { PrismaAdaptivePrepPlanRepository, type AdaptivePrepPlanRow } from "./batch14-repositories";
import { practice } from "./practice";

export const F67_FEATURE_CODE = "R06-F67";
export const F67_EVENT_TYPE = "com.vitatalent.r06.adaptive_7_14_30_day_loop_prep_planner.v1";
export const F67_EVENT_SOURCE = "/api/v2/prod/adaptive-prep-planner";
const DAY_MS = 86_400_000;

const SkillGapSchema = z.object({
  topic: z.string().trim().min(2).max(120),
  severity: z.enum(["HIGH", "MEDIUM", "LOW"]),
  estimatedMinutes: z.number().int().min(15).max(240).default(45),
});

export const CreateAdaptivePrepPlanSchema = z.strictObject({
  targetRole: z.string().trim().min(2).max(120),
  horizonDays: z.union([z.literal(7), z.literal(14), z.literal(30)]),
  interviewDateIso: z.string().datetime(),
  dailyMinutesBudget: z.number().int().min(20).max(240).default(60),
  completed: z.array(z.strictObject({
    dayNumber: z.number().int().min(1).max(30), focusTopic: z.string().trim().min(2).max(120),
    allocatedMinutes: z.number().int().min(1).max(240),
  })).max(30).optional(),
  skippedDayIndices: z.array(z.number().int().min(1).max(30)).max(29).default([]),
  gaps: z.array(SkillGapSchema).min(1).max(20),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
}).refine(d => {
  const excluded = [...d.skippedDayIndices, ...d.completed?.map(c => c.dayNumber) ?? []];
  return excluded.every(i => i <= d.horizonDays) && new Set(excluded).size === excluded.length &&
    d.skippedDayIndices.length < d.horizonDays;
}, "Choose distinct days within the plan and leave at least one available day.");

export type CreateAdaptivePrepPlanInput = z.infer<typeof CreateAdaptivePrepPlanSchema>;

export interface PrepDayBlock {
  readonly dayNumber: number;
  readonly dateIso: string;
  readonly focusTopic: string;
  readonly allocatedMinutes: number;
  readonly rebalancedFromSkipped: boolean;
}

export interface AdaptivePrepPlanResult {
  readonly targetRole: string;
  readonly horizonDays: number;
  readonly scheduledDaysCount: number;
  readonly rebalancedDaysCount: number;
  readonly within3sSla: boolean;
  readonly schedule: readonly PrepDayBlock[];
  readonly scheduleDigestSha256: string;
  readonly degradedFallbackUsed: boolean;
}

const SEVERITY_WEIGHT: Record<"HIGH" | "MEDIUM" | "LOW", number> = {
  HIGH: 3,
  MEDIUM: 2,
  LOW: 1,
};

export function generateAdaptivePrepPlan(
  input: CreateAdaptivePrepPlanInput,
  degraded: boolean,
): AdaptivePrepPlanResult {
  const start = performance.now();
  const interviewMs = Date.parse(input.interviewDateIso);
  const startMs = interviewMs - input.horizonDays * DAY_MS;
  const skipped = new Set(input.skippedDayIndices);

  const sortedGaps = [...input.gaps].sort(
    (a, b) => SEVERITY_WEIGHT[b.severity] - SEVERITY_WEIGHT[a.severity],
  );

  const schedule: PrepDayBlock[] = [];
  let rebalancedDaysCount = 0;
  let gapIdx = 0;

  for (let day = 1; day <= input.horizonDays; day += 1) {
    if (skipped.has(day)) {
      rebalancedDaysCount += 1;
      continue;
    }
    const done = input.completed?.find(c => c.dayNumber === day);
    if (done) {
      schedule.push({ ...done, dateIso: new Date(startMs + (day - 1) * DAY_MS).toISOString(), rebalancedFromSkipped: false });
      if (sortedGaps[gapIdx % sortedGaps.length].topic === done.focusTopic) gapIdx += 1;
      continue;
    }
    const gap = sortedGaps[gapIdx % sortedGaps.length]!;
    gapIdx += 1;

    const allocated = degraded
      ? Math.min(input.dailyMinutesBudget, 30, gap.estimatedMinutes)
      : Math.min(input.dailyMinutesBudget, gap.estimatedMinutes);

    schedule.push({
      dayNumber: day,
      dateIso: new Date(startMs + (day - 1) * DAY_MS).toISOString(),
      focusTopic: gap.topic,
      allocatedMinutes: allocated,
      rebalancedFromSkipped: rebalancedDaysCount > 0,
    });
  }

  const elapsedMs = performance.now() - start;
  const scheduleDigestSha256 = sha256Hex(
    `${input.targetRole}|${input.horizonDays}|${schedule.map((s) => `${s.dateIso}:${s.focusTopic}:${s.allocatedMinutes}`).join(",")}`,
  );

  return {
    targetRole: input.targetRole,
    horizonDays: input.horizonDays,
    scheduledDaysCount: schedule.length,
    rebalancedDaysCount,
    within3sSla: elapsedMs < 3_000,
    schedule,
    scheduleDigestSha256,
    degradedFallbackUsed: degraded,
  };
}

const handlers = practice<AdaptivePrepPlanRow, { readonly horizonDays: number; readonly scheduledDaysCount: number }, z.infer<typeof CreateAdaptivePrepPlanSchema>>({
  feature: F67_FEATURE_CODE,
  source: F67_EVENT_SOURCE,
  event: F67_EVENT_TYPE,
  schema: CreateAdaptivePrepPlanSchema,
  states: ["COMPLETED", "REVIEWED", "IN_PROGRESS", "ACTIVE"],
  roles: ["owner", "admin", "member"],
  repo: new PrismaAdaptivePrepPlanRepository(),
  history: (scope, take, before) => prisma.prodAdaptivePrepPlan.findMany({
    where: { ...scope, deletedAt: null, ...(before ? { id: { lt: before } } : {}) },
    orderBy: { id: "desc" }, take,
  }),
  project(input, degraded) {
    const result = generateAdaptivePrepPlan(input, degraded);
    const status = degraded
      ? "DEGRADED_FALLBACK"
      : result.rebalancedDaysCount > 0
        ? "REBALANCED"
        : "ACTIVE";
    return { result, status, units: 1, fields: {
      horizonDays: result.horizonDays,
      scheduledDaysCount: result.scheduledDaysCount,
    } };
  },
});

export const {
  list: handleF67List, create: handleF67Create, get: handleF67Get,
  patch: handleF67Patch, archive: handleF67Delete, stream: handleF67Stream,
} = handlers;

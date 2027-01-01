import "server-only";

import { z } from "zod";
import { sha256Hex } from "./batch01-kernel";
import { isoInZone } from "@/lib/dates";
import { prisma } from "@/lib/prisma";
import { PrismaWeakSpotScheduleRepository, type WeakSpotScheduleRow } from "./batch12-repositories";
import { practice } from "./practice";

export const F56_FEATURE_CODE = "R06-F56";
export const F56_EVENT_TYPE = "com.vitatalent.r06.spaced_repetition_weak_spot_scheduler.v1";
export const F56_EVENT_SOURCE = "/api/v2/prod/weak-spot-scheduler";
export const F56_AUTO_REQUEUE_THRESHOLD_PCT = 70;
export const F56_MIN_EASINESS_FACTOR = 1.3;
export const F56_DAILY_QUEUE_BUDGET_MINUTES = 10;

const DrillItemSchema = z.object({
  conceptId: z.string().trim().min(1).max(120),
  title: z.string().trim().min(2).max(200),
  scorePct: z.number().min(0).max(100),
  reviewedAt: z.string().datetime().optional(),
  attempts: z.array(z.strictObject({ at: z.string().datetime(), scorePct: z.number().min(0).max(100) })).max(100).optional(),
  previousEasiness: z.number().min(F56_MIN_EASINESS_FACTOR).max(4.0).default(2.5),
  previousIntervalDays: z.number().int().min(0).max(365).default(0),
  repetitions: z.number().int().min(0).max(100).default(0),
  snoozeUntil: z.string().datetime().optional(),
  estimatedMinutes: z.number().int().min(1).max(F56_DAILY_QUEUE_BUDGET_MINUTES).default(2),
});

export const CreateWeakSpotScheduleSchema = z.strictObject({
  timeZone: z.string().min(1).max(80).refine(zone => {
    try { new Intl.DateTimeFormat("en", { timeZone: zone }); return true; }
    catch { return false; }
  }, "Choose a valid time zone.").optional(),
  interviewDateIso: z.string().trim().datetime(),
  drills: z.array(DrillItemSchema).min(1).max(50).refine(items =>
    new Set(items.map(d => d.conceptId)).size === items.length, "Each concept must be unique."),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
}).refine(d => d.drills.every(x =>
  (!x.reviewedAt || Date.parse(x.reviewedAt) < Date.parse(d.interviewDateIso)) &&
  (!x.snoozeUntil || (Date.parse(x.snoozeUntil) < Date.parse(d.interviewDateIso) &&
    (!x.reviewedAt || Date.parse(x.snoozeUntil) > Date.parse(x.reviewedAt))))), "Keep attempts and deferrals in order before the interview.");

export type CreateWeakSpotScheduleInput = z.infer<typeof CreateWeakSpotScheduleSchema>;

export interface ScheduledDrillItem {
  readonly conceptId: string;
  readonly title: string;
  readonly scorePct: number;
  readonly qualityScore: number;
  readonly easinessFactor: number;
  readonly intervalDays: number;
  readonly repetitions: number;
  readonly autoRequeued: boolean;
  readonly estimatedMinutes: number;
  readonly nextReviewAt: string;
}

export interface DailyMicroDrillQueue {
  readonly budgetMinutes: number;
  readonly totalMinutes: number;
  readonly drills: readonly ScheduledDrillItem[];
}

export interface WeakSpotScheduleResult {
  readonly interviewDateIso: string;
  readonly totalDrillsCount: number;
  readonly autoRequeuedCount: number;
  readonly averageScorePct: number;
  readonly scheduledDrills: readonly ScheduledDrillItem[];
  readonly reviewDays?: readonly DailyMicroDrillQueue[];
  readonly unscheduledIds?: readonly string[];
  readonly dailyMicroDrillQueue: DailyMicroDrillQueue;
  readonly scheduleSnapshotSha256: string;
  readonly degradedFallbackUsed: boolean;
}

const DAY_MS = 86_400_000;
const HOUR_MS = 3_600_000;

// Apply calendar intervals in the candidate's zone. During a spring gap,
// advance by the gap instead of moving a review before its intended time.
export function practiceDay(origin: number, days: number, zone?: string) {
  const target = origin + days * DAY_MS;
  if (!zone) return target;
  const wall = (at: number) => Date.parse(isoInZone(new Date(at), zone).slice(0, 19) + "Z");
  const wanted = wall(origin) + days * DAY_MS;
  const shifted = target + wanted - wall(target);
  if (wall(shifted) === wanted) return shifted;
  return Math.max(target, shifted);
}

/**
 * Deterministic SuperMemo SM-2 weak-spot scheduler.
 * Any drill with scorePct < 70 is automatically requeued (intervalDays: 1, repetitions: 0)
 * ahead of interviewDateIso and prioritized into the 10-minute daily micro-drill queue.
 */
export function computeWeakSpotSchedule(
  input: CreateWeakSpotScheduleInput,
  degraded: boolean,
  referenceNowMs?: number,
): WeakSpotScheduleResult {
  const interviewMs = Date.parse(input.interviewDateIso);
  const baseMs = Math.min(referenceNowMs ?? Date.now(), interviewMs - 1);

  const scheduledDrills: ScheduledDrillItem[] = input.drills.map((drill) => {
    const qualityScore = Math.min(5, Math.max(0, Math.round(drill.scorePct / 20)));
    const rawEasiness =
      drill.previousEasiness +
      (0.1 - (5 - qualityScore) * (0.08 + (5 - qualityScore) * 0.02));
    const easinessFactor = Math.max(
      F56_MIN_EASINESS_FACTOR,
      Math.min(4, Number(rawEasiness.toFixed(2))),
    );

    const autoRequeued = drill.scorePct < F56_AUTO_REQUEUE_THRESHOLD_PCT;
    let intervalDays: number;
    let repetitions: number;

    if (autoRequeued) {
      intervalDays = 1;
      repetitions = 0;
    } else if (drill.repetitions === 0) {
      intervalDays = 1;
      repetitions = 1;
    } else if (drill.repetitions === 1) {
      intervalDays = 6;
      repetitions = 2;
    } else {
      intervalDays = Math.max(
        1,
        Math.round(Math.max(1, drill.previousIntervalDays) * easinessFactor),
      );
      repetitions = drill.repetitions + 1;
    }

    intervalDays = Math.min(intervalDays, 365);
    repetitions = Math.min(100, repetitions);
    const origin = drill.reviewedAt ? Date.parse(drill.reviewedAt) : baseMs;
    let dueMs = practiceDay(origin, intervalDays, input.timeZone);
    if (drill.snoozeUntil) dueMs = Math.max(dueMs, Date.parse(drill.snoozeUntil));
    if (Number.isFinite(interviewMs) && dueMs >= interviewMs) {
      dueMs = Math.max(origin, drill.snoozeUntil ? Date.parse(drill.snoozeUntil) : 0, interviewMs - HOUR_MS);
    }

    return {
      conceptId: drill.conceptId,
      title: drill.title,
      scorePct: drill.scorePct,
      qualityScore,
      easinessFactor,
      intervalDays,
      repetitions,
      autoRequeued,
      estimatedMinutes: drill.estimatedMinutes,
      nextReviewAt: new Date(dueMs).toISOString(),
    };
  });

  const prioritized = [...scheduledDrills].sort((a, b) => {
    if (a.autoRequeued !== b.autoRequeued) return a.autoRequeued ? -1 : 1;
    if (a.nextReviewAt !== b.nextReviewAt) return a.nextReviewAt.localeCompare(b.nextReviewAt);
    if (a.scorePct !== b.scorePct) return a.scorePct - b.scorePct;
    if (a.intervalDays !== b.intervalDays) return a.intervalDays - b.intervalDays;
    return a.conceptId.localeCompare(b.conceptId);
  });

  // Place each review at or after its due time. Carry overflow to the
  // next local day, never through a deferral or past the interview.
  const zone = input.timeZone ?? "UTC";
  const day = (ms: number) => isoInZone(new Date(ms), zone).slice(0, 10);
  const budgetMinutes = F56_DAILY_QUEUE_BUDGET_MINUTES;
  const days = new Map<string, { drills: ScheduledDrillItem[]; totalMinutes: number; end: number }>();
  const unscheduledIds: string[] = [];
  const byDue = [...prioritized].sort((a, b) => a.nextReviewAt.localeCompare(b.nextReviewAt));
  for (const item of byDue) {
    const earliest = Math.max(baseMs, Date.parse(item.nextReviewAt));
    let placed = false;
    let start = earliest;
    for (let offset = 0; offset <= scheduledDrills.length; offset++) {
      // Use the same local practice time on subsequent days unless
      // the first slot straddles midnight. Then use the morning.
      if (offset > 0) {
        const sameTime = practiceDay(start, 1, zone);
        start = day(start) !== day(start + item.estimatedMinutes * 60000 - 1)
          ? start + 9 * HOUR_MS : sameTime;
      }
      if (start >= interviewMs) break;
      const date = day(start);
      const bucket = days.get(date) ?? { drills: [], totalMinutes: 0, end: start };
      const at = Math.max(start, bucket.end);
      const end = at + item.estimatedMinutes * 60000;
      if (end > interviewMs) break;
      if (bucket.totalMinutes + item.estimatedMinutes > budgetMinutes || day(end - 1) !== date) continue;
      bucket.drills.push({ ...item, nextReviewAt: new Date(at).toISOString() });
      bucket.totalMinutes += item.estimatedMinutes;
      bucket.end = end;
      days.set(date, bucket);
      placed = true;
      break;
    }
    if (!placed) unscheduledIds.push(item.conceptId);
  }
  const reviewDays = [...days.entries()].sort(([a], [b]) => a.localeCompare(b))
    .map(([, { drills, totalMinutes }]) => ({ budgetMinutes, drills, totalMinutes }));

  const autoRequeuedCount = prioritized.filter((d) => d.autoRequeued).length;
  const totalDrillsCount = prioritized.length;
  const averageScorePct = Math.round(
    prioritized.reduce((sum, d) => sum + d.scorePct, 0) / totalDrillsCount,
  );

  const scheduleSnapshotSha256 = sha256Hex(JSON.stringify([input.interviewDateIso, input.timeZone, prioritized, reviewDays]));

  return {
    interviewDateIso: input.interviewDateIso,
    totalDrillsCount,
    autoRequeuedCount,
    averageScorePct,
    scheduledDrills: prioritized,
    reviewDays, unscheduledIds,
    dailyMicroDrillQueue: reviewDays[0] ?? { budgetMinutes, totalMinutes: 0, drills: [] },
    scheduleSnapshotSha256,
    degradedFallbackUsed: degraded,
  };
}

const handlers = practice<WeakSpotScheduleRow, { readonly autoRequeuedCount: number; readonly totalDrillsCount: number }, z.infer<typeof CreateWeakSpotScheduleSchema>>({
  feature: F56_FEATURE_CODE,
  source: F56_EVENT_SOURCE,
  event: F56_EVENT_TYPE,
  schema: CreateWeakSpotScheduleSchema,
  states: ["MASTERED"],
  roles: ["owner", "admin", "member"],
  repo: new PrismaWeakSpotScheduleRepository(),
  history: (scope, take, before) => prisma.prodWeakSpotSchedule.findMany({
    where: { ...scope, deletedAt: null, ...(before ? { id: { lt: before } } : {}) },
    orderBy: { id: "desc" }, take,
  }),
  project(input, degraded) {
    const result = computeWeakSpotSchedule(input, degraded);
    const status = degraded
      ? "DEGRADED_FALLBACK"
      : result.autoRequeuedCount > 0
        ? "REQUEUE_ACTIVE"
        : "SCHEDULED";
    return { result, status, units: 1, fields: {
      autoRequeuedCount: result.autoRequeuedCount,
      totalDrillsCount: result.totalDrillsCount,
    } };
  },
});

export const {
  list: handleF56List, create: handleF56Create, get: handleF56Get,
  patch: handleF56Patch, archive: handleF56Delete, stream: handleF56Stream,
} = handlers;

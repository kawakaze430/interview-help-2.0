import "server-only";

import { z } from "zod";
import type { PrismaClient } from "@/generated/prisma/client";
import { F56_AUTO_REQUEUE_THRESHOLD_PCT, type CreateWeakSpotScheduleInput } from "./f56-weak-spot-scheduler";

const grade = z.object({
  selectedCase: z.object({ caseId: z.string().min(1).max(32), title: z.string().trim().min(2).max(200) }),
  rubricScorePct: z.number().min(0).max(100),
});

// The newest grade supersedes earlier misses for the same case. Do not
// expose answers or evidence excerpts to the review editor.
export function missedCases(rows: { updatedAt: Date; resultJson: unknown }[]) {
  const seen = new Set<string>();
  const topics: CreateWeakSpotScheduleInput["drills"] = [];
  for (const row of rows) {
    const parsed = grade.safeParse(row.resultJson);
    if (!parsed.success) continue;
    const { selectedCase: item, rubricScorePct: scorePct } = parsed.data;
    if (seen.has(item.caseId)) continue;
    seen.add(item.caseId);
    if (scorePct >= F56_AUTO_REQUEUE_THRESHOLD_PCT) continue;
    topics.push({ conceptId: "case:" + item.caseId, title: item.title, scorePct,
      reviewedAt: row.updatedAt.toISOString(), previousIntervalDays: 0, previousEasiness: 2.5,
      repetitions: 0, estimatedMinutes: 5 });
  }
  return topics;
}

export async function caseReviews(db: Pick<PrismaClient, "prodTenantMembership" | "prodDomainCaseStudySim">) {
  const actorId = "session-owner";
  const memberships = await db.prodTenantMembership.findMany({
    where: { actorId, status: "active" }, select: { tenantId: true, roles: true }, take: 2,
  });
  if (memberships.length !== 1) return [];
  const { roles, tenantId } = memberships[0];
  if (!Array.isArray(roles) || !roles.includes("owner")) return [];
  return missedCases(await db.prodDomainCaseStudySim.findMany({
    where: { tenantId, actorId, deletedAt: null, degradedFallbackUsed: false },
    orderBy: [{ updatedAt: "desc" }, { id: "desc" }], select: { updatedAt: true, resultJson: true }, take: 100,
  }));
}

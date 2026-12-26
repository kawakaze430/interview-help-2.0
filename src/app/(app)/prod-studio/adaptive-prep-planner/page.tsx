import { verifySession } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";
import { isoInZone } from "@/lib/dates";
import { userTimeZone } from "@/lib/time-zone";
import { z } from "zod";
import Workspace from "./workspace";

export default async function Page() {
  await verifySession();
  const zone = await userTimeZone() ?? "UTC";
  const now = new Date();
  const bookings = await prisma.interview.findMany({
    where: { at: { gte: now }, application: { archivedAt: null, awaitingReview: false } },
    select: { at: true }, orderBy: { at: "asc" }, take: 250,
  });
  const occupied = [...new Set(bookings.flatMap(b => b.at ? [isoInZone(b.at, zone).slice(0, 10)] : []))];
  const memberships = await prisma.prodTenantMembership.findMany({
    where: { actorId: "session-owner", status: "active" }, select: { tenantId: true, roles: true }, take: 2,
  });
  const gaps = await prisma.knownGap.findMany({
    where: { application: { archivedAt: null, awaitingReview: false } },
    select: { requirement: true }, orderBy: { createdAt: "desc" }, take: 20,
  });
  const owner = memberships.length === 1 && Array.isArray(memberships[0].roles) && memberships[0].roles.includes("owner");
  const reviews = owner ? await prisma.prodWeakSpotSchedule.findMany({
    where: { actorId: "session-owner", tenantId: memberships[0].tenantId, deletedAt: null },
    orderBy: { updatedAt: "desc" }, select: { resultJson: true }, take: 10,
  }) : [];
  const schedule = z.object({ scheduledDrills: z.array(z.object({
    title: z.string(), autoRequeued: z.boolean(), nextReviewAt: z.string().datetime(),
  })) });
  const due = reviews.flatMap(r => {
    const result = schedule.safeParse(r.resultJson);
    if (!result.success) return [];
    return result.data.scheduledDrills.filter(d => d.autoRequeued || Date.parse(d.nextReviewAt) <= now.getTime()).map(d => d.title);
  });
  return <Workspace occupied={occupied} today={isoInZone(now, zone).slice(0, 10)} topics={[...new Set([...due, ...gaps.map(g => g.requirement)])].slice(0, 20)} />;
}

import { verifySession } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";
import { userTimeZone } from "@/lib/time-zone";
import { isoInZone } from "@/lib/dates";
import Workspace from "./workspace";

export default async function Page() {
  await verifySession();
  const zone = await userTimeZone() ?? "UTC";
  const active = await prisma.application.findMany({
    where: { archivedAt: null, awaitingReview: false, status: { in: ["SENT", "SCREENING", "INTERVIEW", "OFFER"] } },
    orderBy: { updatedAt: "desc" }, take: 100, select: { id: true, updatedAt: true, company: true, role: true, nextInterviewAt: true,
      status: true, offer: { select: { decideBy: true, createdAt: true, updatedAt: true } } },
  });
  return <Workspace applications={active.map(a => ({ id: a.id, revision: (a.offer?.updatedAt || a.updatedAt).toISOString(), company: a.company, role: a.role,
    stage: a.status === "OFFER" ? "OFFER" : a.status === "INTERVIEW" ? "ONSITE" : "SCREEN",
    meeting: a.nextInterviewAt?.toISOString(), decision: a.offer ? isoInZone(a.offer.createdAt, zone).slice(0, 10) : undefined,
    deadline: a.offer?.decideBy?.toISOString().slice(0, 10),
  }))} />;
}

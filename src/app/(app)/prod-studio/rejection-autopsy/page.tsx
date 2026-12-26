import { verifySession } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";
import Workspace from "./workspace";

export default async function Page() {
  await verifySession();
  const records = await prisma.application.findMany({
    where: { status: "REJECTED", archivedAt: null, awaitingReview: false },
    select: { id: true, company: true, role: true, interviews: { select: { notes: true }, orderBy: { round: "desc" }, take: 5 } },
    orderBy: { updatedAt: "desc" }, take: 30,
  });
  return <Workspace sources={records.map(r => ({ id: r.id, label: r.company + " · " + r.role, company: r.company,
    notes: r.interviews.flatMap(i => i.notes.split("\n")).filter(t => t.trim().length >= 3).slice(0, 20).map(t => t.slice(0, 1000)) }))} />;
}

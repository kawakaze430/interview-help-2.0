import { verifySession } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";
import Workspace from "./workspace";

export default async function Page() {
  await verifySession();
  const offers = await prisma.offer.findMany({
    where: { application: { status: "OFFER", archivedAt: null, awaitingReview: false } },
    orderBy: { updatedAt: "desc" }, take: 100,
    select: { id: true, updatedAt: true, salary: true, application: { select: { company: true, role: true } } },
  });
  return <Workspace offers={offers.map(o => ({
    revision: o.id + "." + o.updatedAt.toISOString(), company: o.application.company, role: o.application.role, salary: o.salary,
  }))} />;
}

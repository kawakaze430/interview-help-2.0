import { verifySession } from "@/lib/auth/session";
import { prisma } from "@/lib/prisma";
import { caseReviews } from "@/lib/prod/f56-case-reviews";
import Workspace from "./workspace";

export default async function Page() {
  await verifySession();
  return <Workspace missed={await caseReviews(prisma)} />;
}

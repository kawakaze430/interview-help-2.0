import { handleF19Stream } from "@/lib/prod/f19-onboarding-importer";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF19Stream(request, id);
});

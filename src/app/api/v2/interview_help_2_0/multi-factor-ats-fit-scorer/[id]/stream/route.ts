import { handleF02Stream } from "@/lib/prod/f02-ats-scorer";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF02Stream(request, id);
});

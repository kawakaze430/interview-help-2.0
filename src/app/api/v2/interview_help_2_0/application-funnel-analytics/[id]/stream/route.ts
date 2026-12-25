import { handleF07Stream } from "@/lib/prod/f07-funnel-analytics";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF07Stream(request, id);
});

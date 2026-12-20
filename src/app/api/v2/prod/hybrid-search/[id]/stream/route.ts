import { handleF14Stream } from "@/lib/prod/f14-hybrid-search";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF14Stream(request, id);
});

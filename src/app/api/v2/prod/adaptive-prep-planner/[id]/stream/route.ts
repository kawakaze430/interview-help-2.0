import { handleF67Stream } from "@/lib/prod/f67-adaptive-prep-planner";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF67Stream(request, id);
});

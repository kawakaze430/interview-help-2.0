import { handleF75Stream } from "@/lib/prod/f75-cohort-prep-pack";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF75Stream(request, id);
});

import { handleF68Stream } from "@/lib/prod/f68-reference-brief-pack";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF68Stream(request, id);
});

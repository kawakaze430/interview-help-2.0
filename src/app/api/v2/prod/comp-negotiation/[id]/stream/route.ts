import { handleF54Stream } from "@/lib/prod/f54-comp-negotiation";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF54Stream(request, id);
});

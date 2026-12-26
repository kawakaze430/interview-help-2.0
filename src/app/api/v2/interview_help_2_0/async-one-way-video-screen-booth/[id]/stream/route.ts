import { handleF73Stream } from "@/lib/prod/f73-async-video-booth";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF73Stream(request, id);
});

import { handleF21Stream } from "@/lib/prod/f21-edge-caching";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF21Stream(request, id);
});

import { handleF71Stream } from "@/lib/prod/f71-career-pivot-reframer";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF71Stream(request, id);
});

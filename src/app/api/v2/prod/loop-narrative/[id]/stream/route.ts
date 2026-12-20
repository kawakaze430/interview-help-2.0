import { handleF45Stream } from "@/lib/prod/f45-loop-narrative";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF45Stream(request, id);
});

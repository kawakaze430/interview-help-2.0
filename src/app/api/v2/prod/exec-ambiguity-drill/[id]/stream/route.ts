import { handleF53Stream } from "@/lib/prod/f53-exec-ambiguity-drill";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF53Stream(request, id);
});

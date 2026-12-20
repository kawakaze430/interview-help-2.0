import { handleF80Stream } from "@/lib/prod/f80-autonomous-nl-execution";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF80Stream(request, id);
});

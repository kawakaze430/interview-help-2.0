import { handleF58Stream } from "@/lib/prod/f58-pre-call-grounding";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF58Stream(request, id);
});

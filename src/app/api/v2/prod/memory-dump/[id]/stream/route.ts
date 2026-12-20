import { handleF50Stream } from "@/lib/prod/f50-memory-dump";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF50Stream(request, id);
});

import { handleF65Stream } from "@/lib/prod/f65-behavioral-red-flag";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF65Stream(request, id);
});

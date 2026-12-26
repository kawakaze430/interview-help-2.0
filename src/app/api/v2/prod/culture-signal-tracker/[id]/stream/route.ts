import { handleF76Stream } from "@/lib/prod/f76-culture-signal-tracker";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF76Stream(request, id);
});

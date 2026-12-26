import { handleF56Stream } from "@/lib/prod/f56-weak-spot-scheduler";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF56Stream(request, id);
});

import { handleF42Stream } from "@/lib/prod/f42-whiteboard-drill";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF42Stream(request, id);
});

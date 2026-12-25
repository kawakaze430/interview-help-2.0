import { handleF49Stream } from "@/lib/prod/f49-multi-persona-panel";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF49Stream(request, id);
});

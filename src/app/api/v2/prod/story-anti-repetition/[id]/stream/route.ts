import { handleF52Stream } from "@/lib/prod/f52-story-anti-repetition";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF52Stream(request, id);
});

import { handleF29Stream } from "@/lib/prod/f29-multilingual-voice";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF29Stream(request, id);
});

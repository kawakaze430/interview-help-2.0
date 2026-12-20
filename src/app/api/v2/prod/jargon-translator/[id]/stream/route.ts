import { handleF60Stream } from "@/lib/prod/f60-jargon-translator";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF60Stream(request, id);
});

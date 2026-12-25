import { handleF38Stream } from "@/lib/prod/f38-standalone-web";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF38Stream(request, id);
});

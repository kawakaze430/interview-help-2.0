import { handleF78Stream } from "@/lib/prod/f78-readiness-index-sync";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF78Stream(request, id);
});

import { handleF25Stream } from "@/lib/prod/f25-feature-flags";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF25Stream(request, id);
});

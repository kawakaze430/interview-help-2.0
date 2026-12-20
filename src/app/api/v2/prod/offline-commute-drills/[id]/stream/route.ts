import { handleF61Stream } from "@/lib/prod/f61-offline-commute-drills";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF61Stream(request, id);
});

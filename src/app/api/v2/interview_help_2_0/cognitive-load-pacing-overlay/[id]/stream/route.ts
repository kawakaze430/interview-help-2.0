import { handleF41Stream } from "@/lib/prod/f41-pacing-overlay";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF41Stream(request, id);
});

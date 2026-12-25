import { handleF40Stream } from "@/lib/prod/f40-platform-integration";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF40Stream(request, id);
});

import { handleF77Stream } from "@/lib/prod/f77-mcp-career-coach";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF77Stream(request, id);
});

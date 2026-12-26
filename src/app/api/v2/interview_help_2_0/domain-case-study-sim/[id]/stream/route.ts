import { handleF57Stream } from "@/lib/prod/f57-domain-case-study";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF57Stream(request, id);
});

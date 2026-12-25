import { handleF51Stream } from "@/lib/prod/f51-take-home-reviewer";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF51Stream(request, id);
});

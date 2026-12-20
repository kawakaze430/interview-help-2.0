import { handleF39Stream } from "@/lib/prod/f39-standalone-desktop";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF39Stream(request, id);
});

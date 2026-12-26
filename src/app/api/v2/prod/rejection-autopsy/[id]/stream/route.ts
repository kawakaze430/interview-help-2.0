import { handleF69Stream } from "@/lib/prod/f69-rejection-autopsy";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF69Stream(request, id);
});

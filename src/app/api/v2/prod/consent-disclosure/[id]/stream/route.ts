import { handleF44Stream } from "@/lib/prod/f44-consent-disclosure";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF44Stream(request, id);
});

import { handleF72Stream } from "@/lib/prod/f72-consent-quick-card";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF72Stream(request, id);
});

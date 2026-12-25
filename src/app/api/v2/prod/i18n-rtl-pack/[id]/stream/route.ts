import { handleF33Stream } from "@/lib/prod/f33-i18n-rtl-pack";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF33Stream(request, id);
});

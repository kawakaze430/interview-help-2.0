import { handleF63Stream } from "@/lib/prod/f63-code-grill";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF63Stream(request, id);
});

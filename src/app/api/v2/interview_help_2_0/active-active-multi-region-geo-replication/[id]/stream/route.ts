import { handleF36Stream } from "@/lib/prod/f36-multi-region";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF36Stream(request, id);
});

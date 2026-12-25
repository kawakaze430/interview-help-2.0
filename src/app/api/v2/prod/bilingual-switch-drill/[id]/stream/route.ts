import { handleF70Stream } from "@/lib/prod/f70-bilingual-switch-drill";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF70Stream(request, id);
});

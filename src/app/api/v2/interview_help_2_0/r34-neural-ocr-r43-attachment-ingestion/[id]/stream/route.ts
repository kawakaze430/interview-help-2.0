import { handleF30Stream } from "@/lib/prod/f30-neural-ocr";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF30Stream(request, id);
});

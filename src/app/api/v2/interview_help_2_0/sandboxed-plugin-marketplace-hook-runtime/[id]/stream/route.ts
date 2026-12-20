import { handleF32Stream } from "@/lib/prod/f32-plugin-runtime";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF32Stream(request, id);
});

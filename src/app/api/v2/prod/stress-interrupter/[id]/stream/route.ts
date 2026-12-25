import { handleF47Stream } from "@/lib/prod/f47-stress-interrupter";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF47Stream(request, id);
});

import { handleF43Stream } from "@/lib/prod/f43-code-think-aloud";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF43Stream(request, id);
});

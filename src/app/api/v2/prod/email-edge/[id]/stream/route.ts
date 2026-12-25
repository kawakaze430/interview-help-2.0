import { handleF26Stream } from "@/lib/prod/f26-email-edge";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF26Stream(request, id);
});

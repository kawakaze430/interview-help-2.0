import { handleF66Stream } from "@/lib/prod/f66-eye-contact-coach";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF66Stream(request, id);
});

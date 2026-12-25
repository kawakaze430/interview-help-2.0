import { handleF34Stream } from "@/lib/prod/f34-offline-pwa";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF34Stream(request, id);
});

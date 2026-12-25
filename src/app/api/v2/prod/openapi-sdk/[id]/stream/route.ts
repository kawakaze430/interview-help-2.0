import { handleF16Stream } from "@/lib/prod/f16-openapi-sdk";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF16Stream(request, id);
});

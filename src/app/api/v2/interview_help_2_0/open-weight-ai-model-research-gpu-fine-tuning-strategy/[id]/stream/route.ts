import { handleF79Stream } from "@/lib/prod/f79-open-weight-gpu-strategy";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF79Stream(request, id);
});

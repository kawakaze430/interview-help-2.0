import { handleF74Stream } from "@/lib/prod/f74-e2ee-interview-vault";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF74Stream(request, id);
});

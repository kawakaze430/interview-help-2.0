import { handleF37Stream } from "@/lib/prod/f37-federated-sharing";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF37Stream(request, id);
});

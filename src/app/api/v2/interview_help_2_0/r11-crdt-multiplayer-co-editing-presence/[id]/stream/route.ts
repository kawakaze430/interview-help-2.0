import { handleF22Stream } from "@/lib/prod/f22-crdt-collab";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF22Stream(request, id);
});

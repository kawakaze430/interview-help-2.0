import { handleF46Stream } from "@/lib/prod/f46-company-intel-dossier";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF46Stream(request, id);
});

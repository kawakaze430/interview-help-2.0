import { handleF27Stream } from "@/lib/prod/f27-sso-scim";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF27Stream(request, id);
});

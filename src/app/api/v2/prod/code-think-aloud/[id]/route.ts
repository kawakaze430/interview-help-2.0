import { handleF43Delete, handleF43Get, handleF43Patch } from "@/lib/prod/f43-code-think-aloud";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF43Get(request, id);
});

export const PATCH = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF43Patch(request, id);
});

export const DELETE = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF43Delete(request, id);
});

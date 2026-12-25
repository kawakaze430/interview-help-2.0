import { handleF21Delete, handleF21Get, handleF21Patch } from "@/lib/prod/f21-edge-caching";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF21Get(request, id);
});

export const PATCH = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF21Patch(request, id);
});

export const DELETE = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF21Delete(request, id);
});

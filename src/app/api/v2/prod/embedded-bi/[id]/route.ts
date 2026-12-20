import { handleF23Delete, handleF23Get, handleF23Patch } from "@/lib/prod/f23-embedded-bi";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF23Get(request, id);
});

export const PATCH = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF23Patch(request, id);
});

export const DELETE = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF23Delete(request, id);
});

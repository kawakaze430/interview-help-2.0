import { handleF32Delete, handleF32Get, handleF32Patch } from "@/lib/prod/f32-plugin-runtime";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF32Get(request, id);
});

export const PATCH = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF32Patch(request, id);
});

export const DELETE = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF32Delete(request, id);
});

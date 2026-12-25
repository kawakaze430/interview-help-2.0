import { handleF49Delete, handleF49Get, handleF49Patch } from "@/lib/prod/f49-multi-persona-panel";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF49Get(request, id);
});

export const PATCH = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF49Patch(request, id);
});

export const DELETE = route<{ params: Promise<{ id: string }> }>(async (request, ctx) => {
  const { id } = await ctx.params;
  return handleF49Delete(request, id);
});

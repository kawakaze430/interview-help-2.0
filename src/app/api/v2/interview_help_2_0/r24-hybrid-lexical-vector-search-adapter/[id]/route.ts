import { handleF14Delete, handleF14Get, handleF14Patch } from "@/lib/prod/f14-hybrid-search";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF14Get(request, id);
});

export const PATCH = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF14Patch(request, id);
});

export const DELETE = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF14Delete(request, id);
});

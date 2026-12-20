import { handleF20Delete, handleF20Get, handleF20Patch } from "@/lib/prod/f20-billing-metering";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF20Get(request, id);
});

export const PATCH = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF20Patch(request, id);
});

export const DELETE = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF20Delete(request, id);
});

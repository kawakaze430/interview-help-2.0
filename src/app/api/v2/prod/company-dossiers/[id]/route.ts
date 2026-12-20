import { handleF05Delete, handleF05Get, handleF05Patch } from "@/lib/prod/f05-company-dossiers";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF05Get(request, id);
});

export const PATCH = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF05Patch(request, id);
});

export const DELETE = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF05Delete(request, id);
});

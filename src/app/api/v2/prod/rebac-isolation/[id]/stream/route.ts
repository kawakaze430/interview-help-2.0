import { handleF09Stream } from "@/lib/prod/f09-rebac-isolation";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF09Stream(request, id);
});

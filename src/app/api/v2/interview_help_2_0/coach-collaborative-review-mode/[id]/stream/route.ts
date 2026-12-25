import { handleF08Stream } from "@/lib/prod/f08-coach-review";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF08Stream(request, id);
});

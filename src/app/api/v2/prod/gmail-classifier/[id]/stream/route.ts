import { handleF03Stream } from "@/lib/prod/f03-gmail-classifier";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF03Stream(request, id);
});

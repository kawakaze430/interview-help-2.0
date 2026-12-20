import { handleF10Stream } from "@/lib/prod/f10-ai-router-dlp";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF10Stream(request, id);
});

import { handleF01Stream } from "@/lib/prod/f01-resume-tailoring";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF01Stream(request, id);
});

import { handleF06Stream } from "@/lib/prod/f06-job-clipper";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF06Stream(request, id);
});

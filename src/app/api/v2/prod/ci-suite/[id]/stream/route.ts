import { handleF15Stream } from "@/lib/prod/f15-ci-suite";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF15Stream(request, id);
});

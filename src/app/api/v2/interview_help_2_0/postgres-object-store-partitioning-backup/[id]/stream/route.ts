import { handleF17Stream } from "@/lib/prod/f17-storage-partitioning";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF17Stream(request, id);
});

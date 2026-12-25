import { handleF18Stream } from "@/lib/prod/f18-e2ee-vault";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF18Stream(request, id);
});

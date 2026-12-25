import { handleF13Stream } from "@/lib/prod/f13-cloudevents-bridge";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF13Stream(request, id);
});

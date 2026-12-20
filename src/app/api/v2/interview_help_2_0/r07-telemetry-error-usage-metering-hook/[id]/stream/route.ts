import { handleF11Stream } from "@/lib/prod/f11-telemetry-slo";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF11Stream(request, id);
});

import { handleF20Stream } from "@/lib/prod/f20-billing-metering";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF20Stream(request, id);
});

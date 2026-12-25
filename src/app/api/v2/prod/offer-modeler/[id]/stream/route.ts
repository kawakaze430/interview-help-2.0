import { handleF04Stream } from "@/lib/prod/f04-offer-modeler";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF04Stream(request, id);
});

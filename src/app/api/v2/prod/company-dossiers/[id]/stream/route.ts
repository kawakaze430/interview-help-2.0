import { handleF05Stream } from "@/lib/prod/f05-company-dossiers";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(async (request, { params }) => {
  const { id } = await params;
  return handleF05Stream(request, id);
});

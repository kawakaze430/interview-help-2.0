import { handleF05Create, handleF05List } from "@/lib/prod/f05-company-dossiers";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF05List(request));

export const POST = route(async (request) => handleF05Create(request));

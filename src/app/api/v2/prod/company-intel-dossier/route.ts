import { handleF46Create, handleF46List } from "@/lib/prod/f46-company-intel-dossier";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF46List(request));
export const POST = route(async (request) => handleF46Create(request));

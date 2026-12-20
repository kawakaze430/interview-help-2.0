import { handleF60Create, handleF60List } from "@/lib/prod/f60-jargon-translator";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF60List(request));
export const POST = route(async (request) => handleF60Create(request));

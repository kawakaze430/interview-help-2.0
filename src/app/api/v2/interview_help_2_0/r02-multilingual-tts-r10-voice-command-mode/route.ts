import { handleF29Create, handleF29List } from "@/lib/prod/f29-multilingual-voice";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF29List(request));
export const POST = route(async (request) => handleF29Create(request));

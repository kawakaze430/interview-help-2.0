import { handleF53Create, handleF53List } from "@/lib/prod/f53-exec-ambiguity-drill";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF53List(request));
export const POST = route(async (request) => handleF53Create(request));

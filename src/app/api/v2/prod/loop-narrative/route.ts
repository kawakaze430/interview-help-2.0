import { handleF45Create, handleF45List } from "@/lib/prod/f45-loop-narrative";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF45List(request));
export const POST = route(async (request) => handleF45Create(request));

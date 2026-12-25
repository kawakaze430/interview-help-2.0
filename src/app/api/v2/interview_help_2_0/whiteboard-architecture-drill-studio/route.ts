import { handleF42Create, handleF42List } from "@/lib/prod/f42-whiteboard-drill";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF42List(request));
export const POST = route(async (request) => handleF42Create(request));

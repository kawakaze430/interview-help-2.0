import { handleF65Create, handleF65List } from "@/lib/prod/f65-behavioral-red-flag";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF65List(request));
export const POST = route(async (request) => handleF65Create(request));

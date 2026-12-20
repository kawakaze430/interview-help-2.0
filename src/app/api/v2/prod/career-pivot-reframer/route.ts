import { handleF71Create, handleF71List } from "@/lib/prod/f71-career-pivot-reframer";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF71List(request));
export const POST = route(async (request) => handleF71Create(request));

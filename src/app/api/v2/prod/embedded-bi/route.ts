import { handleF23Create, handleF23List } from "@/lib/prod/f23-embedded-bi";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF23List(request));
export const POST = route(async (request) => handleF23Create(request));

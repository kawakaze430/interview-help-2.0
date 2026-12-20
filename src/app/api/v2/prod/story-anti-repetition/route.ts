import { handleF52Create, handleF52List } from "@/lib/prod/f52-story-anti-repetition";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF52List(request));
export const POST = route(async (request) => handleF52Create(request));

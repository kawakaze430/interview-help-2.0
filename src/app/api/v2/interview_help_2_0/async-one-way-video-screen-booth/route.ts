import { handleF73Create, handleF73List } from "@/lib/prod/f73-async-video-booth";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF73List(request));
export const POST = route(async (request) => handleF73Create(request));

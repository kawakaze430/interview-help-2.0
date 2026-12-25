import { handleF55Create, handleF55List } from "@/lib/prod/f55-blind-peer-swap";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF55List(request));
export const POST = route(async (request) => handleF55Create(request));

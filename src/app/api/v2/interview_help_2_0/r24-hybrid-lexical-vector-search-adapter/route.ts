import { handleF14Create, handleF14List } from "@/lib/prod/f14-hybrid-search";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF14List(request));
export const POST = route(async (request) => handleF14Create(request));

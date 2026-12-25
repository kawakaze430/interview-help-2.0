import { handleF28Create, handleF28List } from "@/lib/prod/f28-lightrag-graph";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF28List(request));
export const POST = route(async (request) => handleF28Create(request));

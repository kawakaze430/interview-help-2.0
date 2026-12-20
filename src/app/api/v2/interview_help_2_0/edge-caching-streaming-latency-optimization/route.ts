import { handleF21Create, handleF21List } from "@/lib/prod/f21-edge-caching";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF21List(request));
export const POST = route(async (request) => handleF21Create(request));

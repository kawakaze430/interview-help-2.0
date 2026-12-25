import { handleF68Create, handleF68List } from "@/lib/prod/f68-reference-brief-pack";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF68List(request));
export const POST = route(async (request) => handleF68Create(request));

import { handleF54Create, handleF54List } from "@/lib/prod/f54-comp-negotiation";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF54List(request));
export const POST = route(async (request) => handleF54Create(request));

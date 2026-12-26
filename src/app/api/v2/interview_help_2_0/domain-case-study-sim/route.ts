import { handleF57Create, handleF57List } from "@/lib/prod/f57-domain-case-study";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF57List(request));
export const POST = route(async (request) => handleF57Create(request));

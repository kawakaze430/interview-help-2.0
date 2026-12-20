import { handleF26Create, handleF26List } from "@/lib/prod/f26-email-edge";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF26List(request));
export const POST = route(async (request) => handleF26Create(request));

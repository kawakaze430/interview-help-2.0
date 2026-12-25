import { handleF44Create, handleF44List } from "@/lib/prod/f44-consent-disclosure";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF44List(request));
export const POST = route(async (request) => handleF44Create(request));

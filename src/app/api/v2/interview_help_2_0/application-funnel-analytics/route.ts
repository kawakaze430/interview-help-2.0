import { handleF07Create, handleF07List } from "@/lib/prod/f07-funnel-analytics";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF07List(request));

export const POST = route(async (request) => handleF07Create(request));

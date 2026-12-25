import { handleF48Create, handleF48List } from "@/lib/prod/f48-accent-clarity";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF48List(request));
export const POST = route(async (request) => handleF48Create(request));

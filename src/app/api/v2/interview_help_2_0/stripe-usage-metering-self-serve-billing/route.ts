import { handleF20Create, handleF20List } from "@/lib/prod/f20-billing-metering";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF20List(request));
export const POST = route(async (request) => handleF20Create(request));

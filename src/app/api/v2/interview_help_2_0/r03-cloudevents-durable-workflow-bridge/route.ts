import { handleF13Create, handleF13List } from "@/lib/prod/f13-cloudevents-bridge";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF13List(request));
export const POST = route(async (request) => handleF13Create(request));

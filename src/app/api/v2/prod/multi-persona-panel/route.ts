import { handleF49Create, handleF49List } from "@/lib/prod/f49-multi-persona-panel";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF49List(request));
export const POST = route(async (request) => handleF49Create(request));

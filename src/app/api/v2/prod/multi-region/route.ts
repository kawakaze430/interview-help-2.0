import { handleF36Create, handleF36List } from "@/lib/prod/f36-multi-region";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF36List(request));
export const POST = route(async (request) => handleF36Create(request));

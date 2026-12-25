import { handleF58Create, handleF58List } from "@/lib/prod/f58-pre-call-grounding";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF58List(request));
export const POST = route(async (request) => handleF58Create(request));

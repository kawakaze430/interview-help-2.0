import { handleF59Create, handleF59List } from "@/lib/prod/f59-project-knowledge-graph";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF59List(request));
export const POST = route(async (request) => handleF59Create(request));

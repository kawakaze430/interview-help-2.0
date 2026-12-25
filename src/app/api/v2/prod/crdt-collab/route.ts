import { handleF22Create, handleF22List } from "@/lib/prod/f22-crdt-collab";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF22List(request));
export const POST = route(async (request) => handleF22Create(request));

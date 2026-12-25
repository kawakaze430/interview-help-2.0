import { handleF70Create, handleF70List } from "@/lib/prod/f70-bilingual-switch-drill";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF70List(request));
export const POST = route(async (request) => handleF70Create(request));

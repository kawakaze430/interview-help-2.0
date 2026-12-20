import { handleF50Create, handleF50List } from "@/lib/prod/f50-memory-dump";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF50List(request));
export const POST = route(async (request) => handleF50Create(request));

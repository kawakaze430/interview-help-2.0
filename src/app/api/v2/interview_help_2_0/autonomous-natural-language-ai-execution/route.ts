import { handleF80Create, handleF80List } from "@/lib/prod/f80-autonomous-nl-execution";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF80List(request));
export const POST = route(async (request) => handleF80Create(request));

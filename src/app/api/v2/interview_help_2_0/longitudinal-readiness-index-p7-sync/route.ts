import { handleF78Create, handleF78List } from "@/lib/prod/f78-readiness-index-sync";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF78List(request));
export const POST = route(async (request) => handleF78Create(request));

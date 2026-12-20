import { handleF41Create, handleF41List } from "@/lib/prod/f41-pacing-overlay";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF41List(request));
export const POST = route(async (request) => handleF41Create(request));

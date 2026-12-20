import { handleF38Create, handleF38List } from "@/lib/prod/f38-standalone-web";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF38List(request));
export const POST = route(async (request) => handleF38Create(request));

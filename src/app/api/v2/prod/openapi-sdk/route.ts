import { handleF16Create, handleF16List } from "@/lib/prod/f16-openapi-sdk";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF16List(request));
export const POST = route(async (request) => handleF16Create(request));

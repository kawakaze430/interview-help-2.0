import { handleF40Create, handleF40List } from "@/lib/prod/f40-platform-integration";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF40List(request));
export const POST = route(async (request) => handleF40Create(request));

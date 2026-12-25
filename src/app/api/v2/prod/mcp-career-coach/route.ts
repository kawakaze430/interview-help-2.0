import { handleF77Create, handleF77List } from "@/lib/prod/f77-mcp-career-coach";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF77List(request));
export const POST = route(async (request) => handleF77Create(request));

import { handleF12Create, handleF12List } from "@/lib/prod/f12-mcp-gateway";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF12List(request));
export const POST = route(async (request) => handleF12Create(request));

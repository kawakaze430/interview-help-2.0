import { handleF63Create, handleF63List } from "@/lib/prod/f63-code-grill";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF63List(request));
export const POST = route(async (request) => handleF63Create(request));

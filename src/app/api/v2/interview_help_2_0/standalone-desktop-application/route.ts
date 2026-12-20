import { handleF39Create, handleF39List } from "@/lib/prod/f39-standalone-desktop";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF39List(request));
export const POST = route(async (request) => handleF39Create(request));

import { handleF47Create, handleF47List } from "@/lib/prod/f47-stress-interrupter";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF47List(request));
export const POST = route(async (request) => handleF47Create(request));

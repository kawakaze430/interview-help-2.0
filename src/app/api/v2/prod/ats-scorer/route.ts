import { handleF02Create, handleF02List } from "@/lib/prod/f02-ats-scorer";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF02List(request));

export const POST = route(async (request) => handleF02Create(request));

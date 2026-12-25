import { handleF61Create, handleF61List } from "@/lib/prod/f61-offline-commute-drills";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF61List(request));
export const POST = route(async (request) => handleF61Create(request));

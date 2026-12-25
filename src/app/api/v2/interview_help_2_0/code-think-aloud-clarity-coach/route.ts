import { handleF43Create, handleF43List } from "@/lib/prod/f43-code-think-aloud";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF43List(request));
export const POST = route(async (request) => handleF43Create(request));

import { handleF66Create, handleF66List } from "@/lib/prod/f66-eye-contact-coach";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF66List(request));
export const POST = route(async (request) => handleF66Create(request));

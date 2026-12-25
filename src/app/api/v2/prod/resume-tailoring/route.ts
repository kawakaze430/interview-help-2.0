import { handleF01Create, handleF01List } from "@/lib/prod/f01-resume-tailoring";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF01List(request));

export const POST = route(async (request) => handleF01Create(request));

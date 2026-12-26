import { handleF56Create, handleF56List } from "@/lib/prod/f56-weak-spot-scheduler";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF56List(request));
export const POST = route(async (request) => handleF56Create(request));

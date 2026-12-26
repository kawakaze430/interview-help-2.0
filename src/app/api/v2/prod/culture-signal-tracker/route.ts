import { handleF76Create, handleF76List } from "@/lib/prod/f76-culture-signal-tracker";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF76List(request));
export const POST = route(async (request) => handleF76Create(request));

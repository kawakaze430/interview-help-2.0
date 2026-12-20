import { handleF79Create, handleF79List } from "@/lib/prod/f79-open-weight-gpu-strategy";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF79List(request));
export const POST = route(async (request) => handleF79Create(request));

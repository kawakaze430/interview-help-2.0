import { handleF67Create, handleF67List } from "@/lib/prod/f67-adaptive-prep-planner";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF67List(request));
export const POST = route(async (request) => handleF67Create(request));

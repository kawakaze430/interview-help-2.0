import { handleF51Create, handleF51List } from "@/lib/prod/f51-take-home-reviewer";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF51List(request));
export const POST = route(async (request) => handleF51Create(request));

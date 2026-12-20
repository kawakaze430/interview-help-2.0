import { handleF25Create, handleF25List } from "@/lib/prod/f25-feature-flags";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF25List(request));
export const POST = route(async (request) => handleF25Create(request));

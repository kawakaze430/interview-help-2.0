import { handleF15Create, handleF15List } from "@/lib/prod/f15-ci-suite";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF15List(request));
export const POST = route(async (request) => handleF15Create(request));

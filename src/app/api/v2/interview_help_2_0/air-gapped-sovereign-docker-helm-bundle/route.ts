import { handleF31Create, handleF31List } from "@/lib/prod/f31-sovereign-deploy";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF31List(request));
export const POST = route(async (request) => handleF31Create(request));

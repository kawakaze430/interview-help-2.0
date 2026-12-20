import { handleF18Create, handleF18List } from "@/lib/prod/f18-e2ee-vault";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF18List(request));
export const POST = route(async (request) => handleF18Create(request));

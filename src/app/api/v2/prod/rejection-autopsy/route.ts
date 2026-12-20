import { handleF69Create, handleF69List } from "@/lib/prod/f69-rejection-autopsy";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF69List(request));
export const POST = route(async (request) => handleF69Create(request));

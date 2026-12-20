import { handleF24Create, handleF24List } from "@/lib/prod/f24-pdf-export";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF24List(request));
export const POST = route(async (request) => handleF24Create(request));

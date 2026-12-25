import { handleF34Create, handleF34List } from "@/lib/prod/f34-offline-pwa";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF34List(request));
export const POST = route(async (request) => handleF34Create(request));

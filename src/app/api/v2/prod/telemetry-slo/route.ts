import { handleF11Create, handleF11List } from "@/lib/prod/f11-telemetry-slo";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF11List(request));
export const POST = route(async (request) => handleF11Create(request));

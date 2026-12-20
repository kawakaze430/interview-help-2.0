import { handleF37Create, handleF37List } from "@/lib/prod/f37-federated-sharing";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF37List(request));
export const POST = route(async (request) => handleF37Create(request));

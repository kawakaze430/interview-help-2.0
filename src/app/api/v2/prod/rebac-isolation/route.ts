import { handleF09Create, handleF09List } from "@/lib/prod/f09-rebac-isolation";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF09List(request));

export const POST = route(async (request) => handleF09Create(request));

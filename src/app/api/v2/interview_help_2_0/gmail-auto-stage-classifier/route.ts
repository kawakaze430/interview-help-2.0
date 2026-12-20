import { handleF03Create, handleF03List } from "@/lib/prod/f03-gmail-classifier";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF03List(request));

export const POST = route(async (request) => handleF03Create(request));

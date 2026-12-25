import { handleF62Create, handleF62List } from "@/lib/prod/f62-thank-you-drafter";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF62List(request));
export const POST = route(async (request) => handleF62Create(request));

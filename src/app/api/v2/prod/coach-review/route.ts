import { handleF08Create, handleF08List } from "@/lib/prod/f08-coach-review";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF08List(request));

export const POST = route(async (request) => handleF08Create(request));

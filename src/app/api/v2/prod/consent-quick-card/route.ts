import { handleF72Create, handleF72List } from "@/lib/prod/f72-consent-quick-card";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF72List(request));
export const POST = route(async (request) => handleF72Create(request));

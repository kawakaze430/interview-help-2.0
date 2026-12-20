import { handleF19Create, handleF19List } from "@/lib/prod/f19-onboarding-importer";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF19List(request));
export const POST = route(async (request) => handleF19Create(request));

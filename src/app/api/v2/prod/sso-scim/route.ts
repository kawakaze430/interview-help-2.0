import { handleF27Create, handleF27List } from "@/lib/prod/f27-sso-scim";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF27List(request));
export const POST = route(async (request) => handleF27Create(request));

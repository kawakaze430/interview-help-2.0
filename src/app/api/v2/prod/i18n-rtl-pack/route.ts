import { handleF33Create, handleF33List } from "@/lib/prod/f33-i18n-rtl-pack";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF33List(request));
export const POST = route(async (request) => handleF33Create(request));

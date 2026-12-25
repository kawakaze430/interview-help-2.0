import { handleF75Create, handleF75List } from "@/lib/prod/f75-cohort-prep-pack";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF75List(request));
export const POST = route(async (request) => handleF75Create(request));

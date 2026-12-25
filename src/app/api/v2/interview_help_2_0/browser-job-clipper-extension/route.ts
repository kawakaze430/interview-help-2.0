import { handleF06Create, handleF06List } from "@/lib/prod/f06-job-clipper";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF06List(request));
export const POST = route(async (request) => handleF06Create(request));

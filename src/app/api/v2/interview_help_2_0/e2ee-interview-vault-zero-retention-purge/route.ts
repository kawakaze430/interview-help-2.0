import { handleF74Create, handleF74List } from "@/lib/prod/f74-e2ee-interview-vault";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF74List(request));
export const POST = route(async (request) => handleF74Create(request));

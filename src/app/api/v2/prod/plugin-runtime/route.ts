import { handleF32Create, handleF32List } from "@/lib/prod/f32-plugin-runtime";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF32List(request));
export const POST = route(async (request) => handleF32Create(request));

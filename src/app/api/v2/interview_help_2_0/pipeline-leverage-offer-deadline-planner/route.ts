import { handleF64Create, handleF64List } from "@/lib/prod/f64-pipeline-leverage";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF64List(request));
export const POST = route(async (request) => handleF64Create(request));

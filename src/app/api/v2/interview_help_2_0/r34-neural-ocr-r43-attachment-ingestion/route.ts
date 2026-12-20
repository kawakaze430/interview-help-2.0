import { handleF30Create, handleF30List } from "@/lib/prod/f30-neural-ocr";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF30List(request));
export const POST = route(async (request) => handleF30Create(request));

import { handleF10Create, handleF10List } from "@/lib/prod/f10-ai-router-dlp";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF10List(request));

export const POST = route(async (request) => handleF10Create(request));

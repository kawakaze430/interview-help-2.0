import { handleF17Create, handleF17List } from "@/lib/prod/f17-storage-partitioning";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF17List(request));
export const POST = route(async (request) => handleF17Create(request));

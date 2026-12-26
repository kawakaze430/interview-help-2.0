import { route } from "@/lib/route";
import { workspace } from "@/lib/prod/workspace";

export const runtime = "nodejs";
export const GET = route(request => workspace(request));
export const POST = route(request => workspace(request));
export const PATCH = route(request => workspace(request));
export const DELETE = route(request => workspace(request));

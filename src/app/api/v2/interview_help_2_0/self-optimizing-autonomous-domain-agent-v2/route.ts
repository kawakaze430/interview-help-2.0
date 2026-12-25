import {
  handleF35Create,
  handleF35List,
} from "@/lib/prod/f35-autonomous-agent-v2";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF35List(request));
export const POST = route(async (request) => handleF35Create(request));

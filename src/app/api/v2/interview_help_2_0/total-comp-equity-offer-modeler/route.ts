import { handleF04Create, handleF04List } from "@/lib/prod/f04-offer-modeler";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route(async (request) => handleF04List(request));

export const POST = route(async (request) => handleF04Create(request));

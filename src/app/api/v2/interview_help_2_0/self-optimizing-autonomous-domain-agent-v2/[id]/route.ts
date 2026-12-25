import {
  handleF35Delete,
  handleF35Get,
  handleF35Patch,
} from "@/lib/prod/f35-autonomous-agent-v2";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(
  async (request, ctx) => {
    const { id } = await ctx.params;
    return handleF35Get(request, id);
  },
);

export const PATCH = route<{ params: Promise<{ id: string }> }>(
  async (request, ctx) => {
    const { id } = await ctx.params;
    return handleF35Patch(request, id);
  },
);

export const DELETE = route<{ params: Promise<{ id: string }> }>(
  async (request, ctx) => {
    const { id } = await ctx.params;
    return handleF35Delete(request, id);
  },
);

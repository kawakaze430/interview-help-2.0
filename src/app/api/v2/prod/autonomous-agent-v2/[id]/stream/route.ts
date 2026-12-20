import { handleF35Stream } from "@/lib/prod/f35-autonomous-agent-v2";
import { route } from "@/lib/route";

export const runtime = "nodejs";

export const GET = route<{ params: Promise<{ id: string }> }>(
  async (request, ctx) => {
    const { id } = await ctx.params;
    return handleF35Stream(request, id);
  },
);

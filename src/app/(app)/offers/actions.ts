"use server";

import { z } from "zod";

import { getAiProvider } from "@/lib/ai";
import { loadTaskOptions } from "@/lib/ai/task-options";
import { negotiateOffer, type NegotiationAdvice } from "@/lib/ai/tasks";
import { offerInputSchema } from "@/lib/offers/calculator";

const coachRequestSchema = z.object({
  targetOffer: offerInputSchema,
  competingOffers: z.array(offerInputSchema).default([]),
  priorities: z.string().max(1000).default(""),
});

export type CoachActionResult =
  | { ok: true; advice: NegotiationAdvice }
  | { ok: false; error: string };

/** Generates AI negotiation strategy, talking points, and a ready-to-send counter-offer email. */
export async function generateNegotiationCoachAction(
  input: z.infer<typeof coachRequestSchema>,
): Promise<CoachActionResult> {
  const parsed = coachRequestSchema.safeParse(input);
  if (!parsed.success) {
    return {
      ok: false,
      error: parsed.error.issues[0]?.message ?? "Please check your offer details and try again.",
    };
  }

  try {
    const [provider, options] = await Promise.all([getAiProvider(), loadTaskOptions()]);
    const { data } = await negotiateOffer(provider, parsed.data, options);
    return { ok: true, advice: data };
  } catch (err) {
    const message = err instanceof Error ? err.message : "Could not generate negotiation advice.";
    return { ok: false, error: message };
  }
}

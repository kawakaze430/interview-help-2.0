import { z } from "zod";

import { calculateOfferBreakdown, formatCurrency, type OfferInput } from "@/lib/offers/calculator";

import { languageRule, NO_EM_DASHES, system, truthfulness, type Task } from "./prompt-parts";

const NEGOTIATE_OFFER_VERSION = "negotiate-offer@1";

export const negotiationAdviceSchema = z.object({
  recommendedCounter: z.object({
    targetBase: z.string(),
    targetSigningBonus: z.string(),
    targetEquity: z.string(),
    rationale: z.string(),
  }),
  leveragePoints: z.array(z.string()).min(1).max(6),
  nonSalaryLevers: z.array(z.string()).min(1).max(5),
  talkingPoints: z.array(z.string()).min(1).max(6),
  counterEmail: z.object({
    subject: z.string(),
    body: z.string(),
  }),
});

export type NegotiationAdvice = z.infer<typeof negotiationAdviceSchema>;

export type NegotiateOfferInput = {
  targetOffer: OfferInput;
  competingOffers: OfferInput[];
  priorities: string;
  candidateSummary?: string;
};

const INSTRUCTIONS = `You are a practical, grounded salary negotiation coach helping a job candidate evaluate and negotiate an offer. Return valid JSON matching the schema.

- recommendedCounter: suggest a realistic, respectful counter-offer (targetBase, targetSigningBonus, targetEquity) and a concise rationale grounded strictly in the provided offer figures and competing offers. Never invent fake competing offers or fake market statistics.
- leveragePoints: 3 to 5 concise bullets explaining the candidate's real negotiation leverage.
- nonSalaryLevers: 3 to 5 non-base levers worth asking for if base salary is capped (signing bonus, earlier performance review, equity refresh, remote/relocation stipend, PTO, title).
- talkingPoints: 3 to 5 short spoken lines the candidate can use on a recruiter call.
- counterEmail: a polite, enthusiastic, ready-to-send counter-offer email with a clear subject and body.`;

function describeOffer(offer: OfferInput): string {
  const b = calculateOfferBreakdown(offer);
  return [
    `${offer.company} — ${offer.role}${offer.location ? ` (${offer.location})` : ""}`,
    `Base: ${formatCurrency(offer.baseSalary, offer.currency)}`,
    `Annual Bonus: ${offer.annualBonusPct}% (${formatCurrency(b.annualBonusAmount, offer.currency)})`,
    `Signing Bonus: ${formatCurrency(offer.signingBonus, offer.currency)}`,
    `Equity: ${formatCurrency(offer.equityTotal, offer.currency)} over ${offer.vestingYears} yrs (${formatCurrency(b.annualEquity, offer.currency)}/yr)`,
    `Other Benefits: ${formatCurrency(offer.otherAnnualBenefits, offer.currency)}/yr`,
    `Year-1 Total: ${formatCurrency(b.year1Total, offer.currency)} | 4-Year Total: ${formatCurrency(b.fourYearTotal, offer.currency)}`,
    offer.notes ? `Notes: ${offer.notes}` : "",
  ]
    .filter(Boolean)
    .join(" | ");
}

/** Generates a structured negotiation plan, talking points, and counter-offer email. */
export const negotiateOffer: Task<NegotiateOfferInput, NegotiationAdvice> = async (
  provider,
  { targetOffer, competingOffers, priorities, candidateSummary },
  options,
) => {
  const data = await provider.complete({
    task: "negotiate-offer",
    system: system(INSTRUCTIONS, truthfulness(options.strict), languageRule(options.language), NO_EM_DASHES),
    messages: [
      {
        role: "user",
        content: [
          `Target offer to negotiate:\n${describeOffer(targetOffer)}`,
          competingOffers.length > 0
            ? `Competing offers:\n${competingOffers.map((o, idx) => `${idx + 1}. ${describeOffer(o)}`).join("\n")}`
            : "Competing offers: None provided.",
          priorities.trim() ? `Candidate priorities:\n${priorities.trim()}` : "",
          candidateSummary?.trim() ? `Candidate background summary:\n${candidateSummary.trim()}` : "",
        ]
          .filter(Boolean)
          .join("\n\n"),
      },
    ],
    schema: negotiationAdviceSchema,
    schemaName: "negotiation_advice",
    creativity: options.creativity,
    signal: options.signal,
  });

  return { data, promptVersion: NEGOTIATE_OFFER_VERSION };
};

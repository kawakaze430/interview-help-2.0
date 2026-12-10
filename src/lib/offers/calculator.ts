import { z } from "zod";

export const offerInputSchema = z.object({
  id: z.string().min(1),
  company: z.string().trim().min(1, "Company name is required"),
  role: z.string().trim().min(1, "Role title is required"),
  location: z.string().trim().default(""),
  currency: z.enum(["USD", "EUR", "GBP", "INR", "CAD", "AUD"]).default("USD"),
  baseSalary: z.number().min(0),
  annualBonusPct: z.number().min(0).max(200).default(0),
  signingBonus: z.number().min(0).default(0),
  equityTotal: z.number().min(0).default(0),
  vestingYears: z.number().min(1).max(10).default(4),
  otherAnnualBenefits: z.number().min(0).default(0),
  notes: z.string().trim().default(""),
});

export type OfferInput = z.infer<typeof offerInputSchema>;

export type OfferBreakdown = {
  id: string;
  company: string;
  role: string;
  currency: OfferInput["currency"];
  baseSalary: number;
  annualBonusAmount: number;
  annualEquity: number;
  signingBonus: number;
  otherAnnualBenefits: number;
  year1Total: number;
  steadyAnnualTotal: number;
  fourYearTotal: number;
  effectiveAnnualAverage: number;
  equitySharePct: number;
};

export type OfferComparisonItem = OfferBreakdown & {
  rankByFourYear: number;
  gapFromTopFourYear: number;
  gapFromTopFourYearPct: number;
  isTopFourYear: boolean;
};

export type OfferComparisonSummary = {
  items: OfferComparisonItem[];
  topOfferId: string | null;
  leverageSignals: string[];
};

/** Computes 1-year, steady-state annual, and 4-year total compensation for a single offer. */
export function calculateOfferBreakdown(raw: OfferInput): OfferBreakdown {
  const offer = offerInputSchema.parse(raw);
  const annualBonusAmount = Math.round((offer.baseSalary * offer.annualBonusPct) / 100);
  const annualEquity = offer.equityTotal > 0 ? Math.round(offer.equityTotal / offer.vestingYears) : 0;
  const steadyAnnualTotal = offer.baseSalary + annualBonusAmount + annualEquity + offer.otherAnnualBenefits;
  const year1Total = steadyAnnualTotal + offer.signingBonus;

  const equityInFourYears =
    offer.equityTotal > 0
      ? Math.round((offer.equityTotal / offer.vestingYears) * Math.min(4, offer.vestingYears))
      : 0;
  const fourYearTotal =
    (offer.baseSalary + annualBonusAmount + offer.otherAnnualBenefits) * 4 +
    offer.signingBonus +
    equityInFourYears;
  const effectiveAnnualAverage = Math.round(fourYearTotal / 4);
  const equitySharePct =
    steadyAnnualTotal > 0 ? Math.round((annualEquity / steadyAnnualTotal) * 100) : 0;

  return {
    id: offer.id,
    company: offer.company,
    role: offer.role,
    currency: offer.currency,
    baseSalary: offer.baseSalary,
    annualBonusAmount,
    annualEquity,
    signingBonus: offer.signingBonus,
    otherAnnualBenefits: offer.otherAnnualBenefits,
    year1Total,
    steadyAnnualTotal,
    fourYearTotal,
    effectiveAnnualAverage,
    equitySharePct,
  };
}

/** Compares multiple offers side by side and surfaces practical negotiation leverage signals. */
export function compareOffers(offers: OfferInput[]): OfferComparisonSummary {
  if (offers.length === 0) {
    return { items: [], topOfferId: null, leverageSignals: [] };
  }

  const breakdowns = offers.map(calculateOfferBreakdown);
  const sorted = [...breakdowns].sort(
    (a, b) => b.fourYearTotal - a.fourYearTotal || b.year1Total - a.year1Total,
  );
  const top = sorted[0];

  const rankById = new Map<string, number>();
  sorted.forEach((item, index) => {
    rankById.set(item.id, index + 1);
  });

  const items: OfferComparisonItem[] = breakdowns.map((item) => {
    const gap = Math.max(0, top.fourYearTotal - item.fourYearTotal);
    const gapPct = top.fourYearTotal > 0 ? Math.round((gap / top.fourYearTotal) * 100) : 0;
    return {
      ...item,
      rankByFourYear: rankById.get(item.id) ?? 1,
      gapFromTopFourYear: gap,
      gapFromTopFourYearPct: gapPct,
      isTopFourYear: item.id === top.id,
    };
  });

  const leverageSignals: string[] = [];

  if (sorted.length >= 2) {
    const runnerUp = sorted[1];
    const spread = top.fourYearTotal - runnerUp.fourYearTotal;
    if (spread > 0) {
      leverageSignals.push(
        `Competing offer leverage: ${top.company} leads ${runnerUp.company} by ${formatCurrency(spread, top.currency)} over 4 years (${formatCurrency(Math.round(spread / 4), top.currency)}/yr).`,
      );
    } else {
      leverageSignals.push(
        `Two competing offers (${top.company} and ${runnerUp.company}) are tied in 4-year total comp—strong leverage to ask for a higher base or signing bonus.`,
      );
    }
  }

  for (const item of breakdowns) {
    if (item.signingBonus === 0 && item.baseSalary > 0) {
      leverageSignals.push(
        `${item.company} includes no signing bonus—often the easiest one-time lever recruiters can approve without changing salary bands.`,
      );
    }
    if (item.equitySharePct >= 35) {
      leverageSignals.push(
        `${item.company} has ${item.equitySharePct}% of annual comp in equity—consider asking for a higher base or Year-1 signing bonus to offset stock risk.`,
      );
    }
  }

  return {
    items,
    topOfferId: top.id,
    leverageSignals,
  };
}

/** Formats monetary values cleanly for the selected currency. */
export function formatCurrency(amount: number, currency: OfferInput["currency"] = "USD"): string {
  return new Intl.NumberFormat("en-US", {
    style: "currency",
    currency,
    maximumFractionDigits: 0,
  }).format(amount);
}

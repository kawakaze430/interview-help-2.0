import { describe, expect, it, vi } from "vitest";

import type { AIProvider } from "@/lib/ai/provider";
import type { OfferInput } from "@/lib/offers/calculator";

import { negotiateOffer, type NegotiationAdvice } from "./negotiate-offer";

const targetOffer: OfferInput = {
  id: "offer-1",
  company: "Acme Cloud",
  role: "Senior Backend Engineer",
  location: "Remote",
  currency: "USD",
  baseSalary: 160000,
  annualBonusPct: 10,
  signingBonus: 0,
  equityTotal: 120000,
  vestingYears: 4,
  otherAnnualBenefits: 3000,
  notes: "Fast-growing team",
};

const competingOffer: OfferInput = {
  id: "offer-2",
  company: "Northstar AI",
  role: "Staff Engineer",
  location: "Remote",
  currency: "USD",
  baseSalary: 175000,
  annualBonusPct: 15,
  signingBonus: 15000,
  equityTotal: 200000,
  vestingYears: 4,
  otherAnnualBenefits: 4000,
  notes: "",
};

describe("negotiateOffer AI task", () => {
  it("sends offer breakdown and competing offers to the provider and returns structured advice", async () => {
    const mockAdvice: NegotiationAdvice = {
      recommendedCounter: {
        targetBase: "$172,000",
        targetSigningBonus: "$15,000",
        targetEquity: "$160,000 over 4 years",
        rationale: "Bridges the gap with the competing Northstar AI package while staying reasonable.",
      },
      leveragePoints: ["Higher competing offer from Northstar AI", "Zero signing bonus currently included"],
      nonSalaryLevers: ["One-time signing bonus", "6-month compensation review"],
      talkingPoints: ["I am excited about Acme Cloud and want to make the compensation work."],
      counterEmail: {
        subject: "Senior Backend Engineer Offer - Compensation Discussion",
        body: "Hi team, thank you for the offer. I am very excited to join Acme Cloud...",
      },
    };

    const complete = vi.fn().mockResolvedValue(mockAdvice);
    const provider = { complete } as unknown as AIProvider;

    const result = await negotiateOffer(
      provider,
      {
        targetOffer,
        competingOffers: [competingOffer],
        priorities: "Higher base salary and a signing bonus",
      },
      { strict: true, language: "en", creativity: "BALANCED" },
    );

    expect(result.promptVersion).toBe("negotiate-offer@1");
    expect(result.data).toEqual(mockAdvice);
    expect(complete).toHaveBeenCalledTimes(1);

    const request = complete.mock.calls[0][0];
    expect(request.task).toBe("negotiate-offer");
    expect(request.messages[0].content).toContain("Acme Cloud");
    expect(request.messages[0].content).toContain("Northstar AI");
    expect(request.messages[0].content).toContain("Higher base salary and a signing bonus");
  });
});

import { describe, expect, it } from "vitest";

import { calculateOfferBreakdown, compareOffers, formatCurrency, type OfferInput } from "./calculator";

const sampleOfferA: OfferInput = {
  id: "offer-a",
  company: "Acme Cloud",
  role: "Senior Backend Engineer",
  location: "Remote",
  currency: "USD",
  baseSalary: 160000,
  annualBonusPct: 10,
  signingBonus: 15000,
  equityTotal: 120000,
  vestingYears: 4,
  otherAnnualBenefits: 4000,
  notes: "",
};

const sampleOfferB: OfferInput = {
  id: "offer-b",
  company: "Northstar AI",
  role: "Staff Software Engineer",
  location: "New York, NY",
  currency: "USD",
  baseSalary: 175000,
  annualBonusPct: 15,
  signingBonus: 0,
  equityTotal: 240000,
  vestingYears: 4,
  otherAnnualBenefits: 5000,
  notes: "",
};

describe("calculateOfferBreakdown", () => {
  it("computes 1-year, steady annual, and 4-year total comp accurately", () => {
    const result = calculateOfferBreakdown(sampleOfferA);
    expect(result.annualBonusAmount).toBe(16000);
    expect(result.annualEquity).toBe(30000);
    expect(result.steadyAnnualTotal).toBe(210000);
    expect(result.year1Total).toBe(225000);
    expect(result.fourYearTotal).toBe(855000);
    expect(result.effectiveAnnualAverage).toBe(213750);
    expect(result.equitySharePct).toBe(14);
  });

  it("handles zero equity and zero bonus cleanly", () => {
    const result = calculateOfferBreakdown({
      ...sampleOfferA,
      annualBonusPct: 0,
      signingBonus: 0,
      equityTotal: 0,
      otherAnnualBenefits: 0,
    });
    expect(result.year1Total).toBe(160000);
    expect(result.fourYearTotal).toBe(640000);
    expect(result.equitySharePct).toBe(0);
  });
});

describe("compareOffers", () => {
  it("ranks offers by 4-year total comp and surfaces leverage signals", () => {
    const summary = compareOffers([sampleOfferA, sampleOfferB]);
    expect(summary.topOfferId).toBe("offer-b");

    const acme = summary.items.find((i) => i.id === "offer-a");
    const northstar = summary.items.find((i) => i.id === "offer-b");
    expect(northstar?.isTopFourYear).toBe(true);
    expect(northstar?.rankByFourYear).toBe(1);
    expect(acme?.rankByFourYear).toBe(2);
    expect(acme?.gapFromTopFourYear).toBeGreaterThan(0);

    expect(summary.leverageSignals.some((s) => s.includes("Competing offer leverage"))).toBe(true);
    expect(summary.leverageSignals.some((s) => s.includes("no signing bonus"))).toBe(true);
  });

  it("returns empty summary when given no offers", () => {
    expect(compareOffers([])).toEqual({ items: [], topOfferId: null, leverageSignals: [] });
  });
});

describe("formatCurrency", () => {
  it("formats USD without decimals", () => {
    expect(formatCurrency(165000, "USD")).toBe("$165,000");
  });
});

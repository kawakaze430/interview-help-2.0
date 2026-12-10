"use client";

import { Check, Copy, Plus, Sparkles, Trash2, Trophy } from "lucide-react";
import { useMemo, useState, useTransition } from "react";

import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import type { NegotiationAdvice } from "@/lib/ai/tasks/negotiate-offer";
import { compareOffers, formatCurrency, type OfferInput } from "@/lib/offers/calculator";

import { generateNegotiationCoachAction } from "./actions";

export type SeededOfferApplication = {
  id: string;
  company: string;
  role: string;
  location: string;
};

const CURRENCIES: OfferInput["currency"][] = ["USD", "EUR", "GBP", "INR", "CAD", "AUD"];

function makeBlankOffer(index: number, seed?: SeededOfferApplication): OfferInput {
  return {
    id: seed ? `app-${seed.id}` : `offer-${Date.now()}-${index}`,
    company: seed?.company || `Company ${index + 1}`,
    role: seed?.role || "Software Engineer",
    location: seed?.location || "Remote",
    currency: "USD",
    baseSalary: index === 0 ? 150000 : 165000,
    annualBonusPct: 10,
    signingBonus: index === 0 ? 10000 : 0,
    equityTotal: index === 0 ? 120000 : 180000,
    vestingYears: 4,
    otherAnnualBenefits: 3000,
    notes: "",
  };
}

export function OfferCoachClient({ seededOffers }: { seededOffers: SeededOfferApplication[] }) {
  const [offers, setOffers] = useState<OfferInput[]>(() =>
    seededOffers.length > 0
      ? seededOffers.map((seed, idx) => makeBlankOffer(idx, seed))
      : [makeBlankOffer(0), makeBlankOffer(1)],
  );
  const [targetId, setTargetId] = useState<string>(() => offers[0]?.id ?? "");
  const [priorities, setPriorities] = useState(
    "Maximize base salary and Year-1 cash while keeping the relationship warm.",
  );
  const [advice, setAdvice] = useState<NegotiationAdvice | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [isPending, startTransition] = useTransition();

  const comparison = useMemo(() => compareOffers(offers), [offers]);
  const activeTargetId = offers.some((o) => o.id === targetId) ? targetId : (offers[0]?.id ?? "");

  const updateOffer = <K extends keyof OfferInput>(id: string, key: K, value: OfferInput[K]) => {
    setOffers((prev) => prev.map((item) => (item.id === id ? { ...item, [key]: value } : item)));
  };

  const addOffer = () => {
    const next = makeBlankOffer(offers.length);
    setOffers((prev) => [...prev, next]);
    if (!activeTargetId) setTargetId(next.id);
  };

  const removeOffer = (id: string) => {
    setOffers((prev) => prev.filter((item) => item.id !== id));
  };

  const handleGenerateAdvice = () => {
    const targetOffer = offers.find((o) => o.id === activeTargetId);
    if (!targetOffer) return;
    const competingOffers = offers.filter((o) => o.id !== activeTargetId);
    setError(null);
    startTransition(async () => {
      const result = await generateNegotiationCoachAction({
        targetOffer,
        competingOffers,
        priorities,
      });
      if (result.ok) {
        setAdvice(result.advice);
      } else {
        setError(result.error);
      }
    });
  };

  const copyCounterEmail = async () => {
    if (!advice) return;
    const text = `Subject: ${advice.counterEmail.subject}\n\n${advice.counterEmail.body}`;
    await navigator.clipboard.writeText(text);
    setCopied(true);
    setTimeout(() => setCopied(false), 2000);
  };

  return (
    <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 pb-12">
      <div className="flex flex-wrap items-end justify-between gap-4">
        <div>
          <h1 className="text-2xl font-semibold tracking-tight text-ink">
            Offer Comparison & Negotiation Coach
          </h1>
          <p className="mt-1 text-sm text-muted">
            Compare 1-year and 4-year total compensation side by side, spot leverage, and draft a
            polite counter-offer email.
          </p>
        </div>
        <Button variant="secondary" onClick={addOffer}>
          <Plus size={15} aria-hidden="true" />
          Add offer
        </Button>
      </div>

      {/* Side-by-side comparison cards */}
      {comparison.items.length > 0 && (
        <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-3">
          {comparison.items.map((item) => (
            <Card key={item.id} className="flex flex-col gap-3 p-5">
              <div className="flex items-start justify-between gap-2">
                <div>
                  <div className="flex items-center gap-2">
                    <h2 className="text-base font-semibold text-ink">{item.company}</h2>
                    {item.isTopFourYear && comparison.items.length > 1 && (
                      <span className="inline-flex items-center gap-1 rounded-full bg-primary px-2 py-0.5 text-[11px] font-semibold text-on-primary">
                        <Trophy size={11} aria-hidden="true" />
                        Top 4-Yr
                      </span>
                    )}
                  </div>
                  <p className="text-xs text-muted">{item.role}</p>
                </div>
                <span className="text-xs font-medium text-muted">#{item.rankByFourYear}</span>
              </div>

              <div className="grid grid-cols-2 gap-3 rounded-control border border-line-card bg-input p-3">
                <div>
                  <div className="text-[11px] text-muted">Year 1 Total</div>
                  <div className="text-lg font-semibold text-ink tabular-nums">
                    {formatCurrency(item.year1Total, item.currency)}
                  </div>
                </div>
                <div>
                  <div className="text-[11px] text-muted">4-Year Total</div>
                  <div className="text-lg font-semibold text-ink tabular-nums">
                    {formatCurrency(item.fourYearTotal, item.currency)}
                  </div>
                </div>
              </div>

              <dl className="grid grid-cols-2 gap-x-3 gap-y-1 text-xs">
                <dt className="text-muted">Base salary</dt>
                <dd className="text-right font-medium text-ink tabular-nums">
                  {formatCurrency(item.baseSalary, item.currency)}
                </dd>
                <dt className="text-muted">Annual bonus</dt>
                <dd className="text-right font-medium text-ink tabular-nums">
                  {formatCurrency(item.annualBonusAmount, item.currency)}
                </dd>
                <dt className="text-muted">Annual equity</dt>
                <dd className="text-right font-medium text-ink tabular-nums">
                  {formatCurrency(item.annualEquity, item.currency)}
                </dd>
                <dt className="text-muted">Signing bonus</dt>
                <dd className="text-right font-medium text-ink tabular-nums">
                  {formatCurrency(item.signingBonus, item.currency)}
                </dd>
                <dt className="text-muted">Avg / year (4 yr)</dt>
                <dd className="text-right font-semibold text-ink tabular-nums">
                  {formatCurrency(item.effectiveAnnualAverage, item.currency)}
                </dd>
              </dl>

              {!item.isTopFourYear && item.gapFromTopFourYear > 0 && (
                <p className="text-xs text-muted">
                  Trails top offer by{" "}
                  <span className="font-medium text-ink">
                    {formatCurrency(item.gapFromTopFourYear, item.currency)}
                  </span>{" "}
                  ({item.gapFromTopFourYearPct}%) over 4 years.
                </p>
              )}
            </Card>
          ))}
        </div>
      )}

      {/* Automatic leverage signals */}
      {comparison.leverageSignals.length > 0 && (
        <Card className="p-5">
          <h2 className="text-sm font-semibold text-ink">Detected Negotiation Leverage</h2>
          <ul className="mt-2 list-disc space-y-1.5 pl-5 text-sm text-muted">
            {comparison.leverageSignals.map((signal, idx) => (
              <li key={idx}>{signal}</li>
            ))}
          </ul>
        </Card>
      )}

      {/* Editable offer forms */}
      <div className="grid gap-4 lg:grid-cols-2">
        {offers.map((offer, idx) => (
          <Card key={offer.id} className="flex flex-col gap-4 p-5">
            <div className="flex items-center justify-between">
              <h3 className="text-sm font-semibold text-ink">Offer {idx + 1} Details</h3>
              {offers.length > 1 && (
                <Button
                  variant="danger-text"
                  size="sm"
                  onClick={() => removeOffer(offer.id)}
                  aria-label={`Remove ${offer.company}`}
                >
                  <Trash2 size={14} aria-hidden="true" />
                  Remove
                </Button>
              )}
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
              <Input
                label="Company"
                value={offer.company}
                onChange={(e) => updateOffer(offer.id, "company", e.target.value)}
              />
              <Input
                label="Role"
                value={offer.role}
                onChange={(e) => updateOffer(offer.id, "role", e.target.value)}
              />
              <Input
                label="Location"
                value={offer.location}
                onChange={(e) => updateOffer(offer.id, "location", e.target.value)}
              />
              <div className="flex flex-col gap-1.5">
                <label className="text-sm font-medium text-ink" htmlFor={`currency-${offer.id}`}>
                  Currency
                </label>
                <select
                  id={`currency-${offer.id}`}
                  value={offer.currency}
                  onChange={(e) =>
                    updateOffer(offer.id, "currency", e.target.value as OfferInput["currency"])
                  }
                  className="h-10 rounded-control border border-line-control bg-input px-3 text-sm text-ink"
                >
                  {CURRENCIES.map((cur) => (
                    <option key={cur} value={cur}>
                      {cur}
                    </option>
                  ))}
                </select>
              </div>

              <Input
                label="Base Salary"
                type="number"
                min={0}
                value={offer.baseSalary}
                onChange={(e) => updateOffer(offer.id, "baseSalary", Number(e.target.value) || 0)}
              />
              <Input
                label="Annual Bonus (%)"
                type="number"
                min={0}
                max={200}
                value={offer.annualBonusPct}
                onChange={(e) =>
                  updateOffer(offer.id, "annualBonusPct", Number(e.target.value) || 0)
                }
              />
              <Input
                label="Signing Bonus"
                type="number"
                min={0}
                value={offer.signingBonus}
                onChange={(e) => updateOffer(offer.id, "signingBonus", Number(e.target.value) || 0)}
              />
              <Input
                label="Total Equity / RSU Grant"
                type="number"
                min={0}
                value={offer.equityTotal}
                onChange={(e) => updateOffer(offer.id, "equityTotal", Number(e.target.value) || 0)}
              />
              <Input
                label="Vesting Period (Years)"
                type="number"
                min={1}
                max={10}
                value={offer.vestingYears}
                onChange={(e) =>
                  updateOffer(offer.id, "vestingYears", Math.max(1, Number(e.target.value) || 4))
                }
              />
              <Input
                label="Other Annual Benefits"
                type="number"
                min={0}
                value={offer.otherAnnualBenefits}
                onChange={(e) =>
                  updateOffer(offer.id, "otherAnnualBenefits", Number(e.target.value) || 0)
                }
              />
            </div>
          </Card>
        ))}
      </div>

      {/* AI Negotiation Coach Panel */}
      <Card className="flex flex-col gap-4 p-6">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-base font-semibold text-ink">AI Negotiation Coach</h2>
            <p className="text-xs text-muted">
              Select the offer you want to negotiate and generate a realistic counter-offer plan and
              email script.
            </p>
          </div>
          <Button onClick={handleGenerateAdvice} disabled={isPending || offers.length === 0}>
            <Sparkles size={15} aria-hidden="true" />
            {isPending ? "Generating plan..." : "Generate AI Negotiation Plan"}
          </Button>
        </div>

        <div className="grid gap-3 sm:grid-cols-2">
          <div className="flex flex-col gap-1.5">
            <label className="text-sm font-medium text-ink" htmlFor="target-offer-select">
              Offer to Negotiate
            </label>
            <select
              id="target-offer-select"
              value={activeTargetId}
              onChange={(e) => setTargetId(e.target.value)}
              className="h-10 rounded-control border border-line-control bg-input px-3 text-sm text-ink"
            >
              {offers.map((offer) => (
                <option key={offer.id} value={offer.id}>
                  {offer.company} — {offer.role}
                </option>
              ))}
            </select>
          </div>
          <Input
            label="Your Priorities"
            value={priorities}
            onChange={(e) => setPriorities(e.target.value)}
            placeholder="e.g. Higher base, signing bonus, remote flexibility"
          />
        </div>

        {error && (
          <p role="alert" className="rounded-control border border-danger-control p-3 text-sm text-error-strong">
            {error}
          </p>
        )}

        {advice && (
          <div className="mt-2 flex flex-col gap-5 border-t border-line-card pt-5">
            <div className="grid gap-3 sm:grid-cols-3">
              <div className="rounded-control border border-line-card bg-input p-3.5">
                <div className="text-xs text-muted">Target Base</div>
                <div className="mt-0.5 text-base font-semibold text-ink">
                  {advice.recommendedCounter.targetBase}
                </div>
              </div>
              <div className="rounded-control border border-line-card bg-input p-3.5">
                <div className="text-xs text-muted">Target Signing Bonus</div>
                <div className="mt-0.5 text-base font-semibold text-ink">
                  {advice.recommendedCounter.targetSigningBonus}
                </div>
              </div>
              <div className="rounded-control border border-line-card bg-input p-3.5">
                <div className="text-xs text-muted">Target Equity</div>
                <div className="mt-0.5 text-base font-semibold text-ink">
                  {advice.recommendedCounter.targetEquity}
                </div>
              </div>
            </div>

            <p className="text-sm text-ink">{advice.recommendedCounter.rationale}</p>

            <div className="grid gap-4 md:grid-cols-3">
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Your Leverage
                </h3>
                <ul className="mt-2 list-disc space-y-1.5 pl-4 text-sm text-ink">
                  {advice.leveragePoints.map((pt, i) => (
                    <li key={i}>{pt}</li>
                  ))}
                </ul>
              </div>
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Non-Salary Levers
                </h3>
                <ul className="mt-2 list-disc space-y-1.5 pl-4 text-sm text-ink">
                  {advice.nonSalaryLevers.map((pt, i) => (
                    <li key={i}>{pt}</li>
                  ))}
                </ul>
              </div>
              <div>
                <h3 className="text-xs font-semibold uppercase tracking-wide text-muted">
                  Call Talking Points
                </h3>
                <ul className="mt-2 list-disc space-y-1.5 pl-4 text-sm text-ink">
                  {advice.talkingPoints.map((pt, i) => (
                    <li key={i}>{pt}</li>
                  ))}
                </ul>
              </div>
            </div>

            <div className="rounded-control border border-line-card bg-input p-4">
              <div className="flex items-center justify-between gap-2">
                <h3 className="text-sm font-semibold text-ink">
                  Counter-Offer Email Draft
                </h3>
                <Button variant="secondary" size="sm" onClick={copyCounterEmail}>
                  {copied ? <Check size={14} aria-hidden="true" /> : <Copy size={14} aria-hidden="true" />}
                  {copied ? "Copied" : "Copy email"}
                </Button>
              </div>
              <p className="mt-2 text-xs font-medium text-muted">
                Subject: <span className="text-ink">{advice.counterEmail.subject}</span>
              </p>
              <pre className="mt-2 whitespace-pre-wrap font-sans text-sm text-ink">
                {advice.counterEmail.body}
              </pre>
            </div>
          </div>
        )}
      </Card>
    </div>
  );
    }

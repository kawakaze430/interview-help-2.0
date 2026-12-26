import "server-only";

import { z } from "zod";
import { sha256Hex } from "./batch01-kernel";
import { prisma } from "@/lib/prisma";
import { PrismaCompNegotiationRoleplayRepository, type CompNegotiationRoleplayRow } from "./batch11-repositories";
import { practice } from "./practice";

export const F54_FEATURE_CODE = "R06-F54";
export const F54_EVENT_TYPE = "com.vitatalent.r06.offer_comp_negotiation_roleplay.v1";
export const F54_EVENT_SOURCE = "/api/v2/prod/comp-negotiation";
export const F54_DEGRADED_SLA_MS = 500;

export const PushbackScenarioIdSchema = z.enum([
  "band_cap",
  "equity_refresh_promise",
  "exploding_deadline",
  "competing_offer_proof",
  "sign_on_bridge",
]);

export type PushbackScenarioId = z.infer<typeof PushbackScenarioIdSchema>;

export const CreateCompNegotiationSchema = z.strictObject({
  currency: z.literal("USD").optional(),
  companyName: z.string().trim().min(2).max(120).optional(),
  roleTitle: z.string().trim().min(2).max(120).optional(),
  baseOfferUsd: z.number().finite().positive().max(2_000_000),
  equityAnnualUsd: z.number().finite().min(0).max(5_000_000),
  signOnUsd: z.number().finite().min(0).max(2_000_000),
  targetTotalCompUsd: z.number().finite().positive().max(10_000_000),
  competingOfferUsd: z.number().finite().min(0).max(10_000_000).optional(),
  explodingDeadlineHours: z.number().int().min(1).max(720).default(72),
  floorUsd: z.number().int().min(0).max(10000000).optional(),
  offerRevision: z.string().trim().max(200).optional(),
  proposal: z.string().trim().max(5000).optional(),
  replies: z.partialRecord(PushbackScenarioIdSchema, z.string().trim().max(1500)).optional(),
  simulateDegraded: z.boolean().default(false),
  targetTenantId: z.string().trim().min(1).max(128).optional(),
});

export type CreateCompNegotiationInput = z.infer<typeof CreateCompNegotiationSchema>;

export type LeverageState =
  | "STRONG_BATNA"
  | "MODERATE_BATNA"
  | "ANCHOR_BRIDGE"
  | "AT_OR_ABOVE_TARGET";

export interface PushbackScenario {
  readonly scenarioId: PushbackScenarioId;
  readonly label: string;
  readonly targetLever: "base" | "equity" | "sign_on" | "timeline" | "total_comp";
  readonly recruiterObjection: string;
  readonly batnaLeverageGuidance: string;
  readonly candidateCounterScript: string;
  readonly recommendedAskUsd: number;
  readonly escalationRisk: "low" | "medium" | "high";
}

export interface CompNegotiationResult {
  readonly belowFloor: boolean;
  readonly unanswered: PushbackScenarioId[];
  readonly companyName: string;
  readonly roleTitle: string;
  readonly baseOfferUsd: number;
  readonly equityAnnualUsd: number;
  readonly signOnUsd: number;
  readonly targetTotalCompUsd: number;
  readonly competingOfferUsd: number;
  readonly yearOneTotalCompUsd: number;
  readonly steadyStateTotalCompUsd: number;
  readonly anchorGapUsd: number;
  readonly batnaUsd: number;
  readonly batnaDeltaUsd: number;
  readonly leverageState: LeverageState;
  readonly recommendedCounter: {
    readonly baseUsd: number;
    readonly equityAnnualUsd: number;
    readonly signOnUsd: number;
    readonly totalCompYearOneUsd: number;
  };
  readonly scenarios: readonly PushbackScenario[];
  readonly scenarioCount: number;
  readonly scenarioManifestSha256: string;
  readonly degradedSlaMs: number;
  readonly withinDegradedSla: boolean;
  readonly degradedFallbackUsed: boolean;
}

function formatUsd(amount: number): string {
  return `$${Math.round(amount).toLocaleString("en-US")}`;
}

export function simulateCompNegotiation(
  input: CreateCompNegotiationInput,
  degraded: boolean,
  elapsedMs: number,
): CompNegotiationResult {
  const companyName = input.companyName ?? "Target Company";
  const roleTitle = input.roleTitle ?? "Senior Engineer";
  const baseOfferUsd = Math.round(input.baseOfferUsd);
  const equityAnnualUsd = Math.round(input.equityAnnualUsd);
  const signOnUsd = Math.round(input.signOnUsd);
  const targetTotalCompUsd = Math.max(Math.round(input.targetTotalCompUsd), input.floorUsd ?? 0);
  const competingOfferUsd = Math.round(input.competingOfferUsd ?? 0);

  const yearOneTotalCompUsd = baseOfferUsd + equityAnnualUsd + signOnUsd;
  const steadyStateTotalCompUsd = baseOfferUsd + equityAnnualUsd;
  const anchorGapUsd = targetTotalCompUsd - yearOneTotalCompUsd;
  const batnaUsd = competingOfferUsd;
  const batnaDeltaUsd = competingOfferUsd > 0 ? yearOneTotalCompUsd - competingOfferUsd : 0;

  let leverageState: LeverageState;
  if (competingOfferUsd >= targetTotalCompUsd && competingOfferUsd > 0) {
    leverageState = "STRONG_BATNA";
  } else if (competingOfferUsd > 0 && competingOfferUsd >= steadyStateTotalCompUsd) {
    leverageState = "MODERATE_BATNA";
  } else if (anchorGapUsd > 0) {
    leverageState = "ANCHOR_BRIDGE";
  } else {
    leverageState = "AT_OR_ABOVE_TARGET";
  }

  const positiveGap = Math.max(anchorGapUsd, 0);
  const baseDelta = Math.round(positiveGap * 0.25);
  const equityDelta = Math.round(positiveGap * 0.45);
  const signOnDelta = positiveGap - baseDelta - equityDelta;

  const recommendedCounter = {
    baseUsd: baseOfferUsd + baseDelta,
    equityAnnualUsd: equityAnnualUsd + equityDelta,
    signOnUsd: signOnUsd + signOnDelta,
    totalCompYearOneUsd: baseOfferUsd + baseDelta + equityAnnualUsd + equityDelta + signOnUsd + signOnDelta,
  };

  const deadlineHours = input.explodingDeadlineHours ?? 72;
  const modeNote = degraded ? " [limited analysis]" : "";

  const objections: PushbackScenario[] = [
    {
      scenarioId: "band_cap",
      label: "Base Salary Band Cap",
      targetLever: "base",
      recruiterObjection: `Your requested base exceeds the top of our band for ${roleTitle}; ${formatUsd(baseOfferUsd)} is our ceiling.${modeNote}`,
      batnaLeverageGuidance:
        leverageState === "STRONG_BATNA"
          ? `Use your competing offer (${formatUsd(competingOfferUsd)}) to pivot from band exceptions to equity and sign-on levers.`
          : "Acknowledge internal equity bands, then request either an upper-level calibration or non-base comp.",
      candidateCounterScript: `I understand base bands are structured at ${companyName}. If ${formatUsd(baseOfferUsd)} is the hard base cap, can we bridge the remaining ${formatUsd(Math.max(positiveGap, 0))} gap via annual equity or a one-time sign-on so Year-1 lands at ${formatUsd(targetTotalCompUsd)}?`,
      recommendedAskUsd: recommendedCounter.baseUsd,
      escalationRisk: "medium",
    },
    {
      scenarioId: "equity_refresh_promise",
      label: "Unwritten Equity Refresh Promise",
      targetLever: "equity",
      recruiterObjection: `We cannot increase the initial ${formatUsd(equityAnnualUsd)}/yr grant, but top performers receive strong annual refreshers.`,
      batnaLeverageGuidance:
        "Discount unguaranteed future refreshers heavily; anchor on written Day-1 grant value and vesting schedule.",
      candidateCounterScript: `I am excited to earn strong refreshers over time, though I need to evaluate the offer on guaranteed Year-1 terms. Moving the annual equity grant from ${formatUsd(equityAnnualUsd)} to ${formatUsd(recommendedCounter.equityAnnualUsd)} makes this decision straightforward today.`,
      recommendedAskUsd: recommendedCounter.equityAnnualUsd,
      escalationRisk: "low",
    },
    {
      scenarioId: "exploding_deadline",
      label: "Exploding Offer Deadline",
      targetLever: "timeline",
      recruiterObjection: `We need a signed decision within ${deadlineHours} hours or we will have to release the headcount.`,
      batnaLeverageGuidance:
        "Stay calm and professional; request a specific extension tied to completing conversations with the hiring manager and reviewing final written numbers.",
      candidateCounterScript: `I am genuinely excited about ${companyName} and want to give this decision full diligence rather than rushing. Could we extend the deadline by 5 business days so I can review the written details alongside the hiring manager and sign with confidence?`,
      recommendedAskUsd: targetTotalCompUsd,
      escalationRisk: "high",
    },
    {
      scenarioId: "competing_offer_proof",
      label: "Request for Competing Offer Proof",
      targetLever: "total_comp",
      recruiterObjection:
        competingOfferUsd > 0
          ? `To take ${formatUsd(targetTotalCompUsd)} to comp committee, can you share the written competing offer letter showing ${formatUsd(competingOfferUsd)}?`
          : `To justify going above ${formatUsd(yearOneTotalCompUsd)}, our comp committee requires proof of a competing offer.`,
      batnaLeverageGuidance:
        "Never share confidential offer letters verbatim; offer a concise verbal summary of the total comp structure and emphasize your market value.",
      candidateCounterScript:
        competingOfferUsd > 0
          ? `Out of respect for the other company's confidentiality, I do not forward offer letters. I can confirm the competing package is ${formatUsd(competingOfferUsd)} total annual comp; if ${companyName} can reach ${formatUsd(targetTotalCompUsd)}, I can review updated written terms.`
          : `I prefer not to rely on third-party paperwork to set scope. Based on the impact expected for ${roleTitle} and market benchmarks, ${formatUsd(targetTotalCompUsd)} reflects the package where I can commit immediately.`,
      recommendedAskUsd: targetTotalCompUsd,
      escalationRisk: "medium",
    },
    {
      scenarioId: "sign_on_bridge",
      label: "Sign-On Bonus Bridge",
      targetLever: "sign_on",
      recruiterObjection: `Comp committee can hold steady on base and equity, so we would need a very strong reason to raise the ${formatUsd(signOnUsd)} sign-on.`,
      batnaLeverageGuidance:
        "Frame sign-on as a low-recurring-cost bridge that closes the Year-1 gap without breaking ongoing salary or equity bands.",
      candidateCounterScript: `Because a sign-on does not increase ongoing annual run-rate or disrupt internal bands, raising the sign-on from ${formatUsd(signOnUsd)} to ${formatUsd(recommendedCounter.signOnUsd)} cleanly bridges the Year-1 transition gap for my review.`,
      recommendedAskUsd: recommendedCounter.signOnUsd,
      escalationRisk: "low",
    },
  ];

  const scenarios = objections.map(scenario => {
    if (positiveGap > 0 || scenario.scenarioId === "exploding_deadline" || scenario.scenarioId === "competing_offer_proof") {
      return scenario;
    }
    return { ...scenario, candidateCounterScript:
      "The proposed first-year amount meets my target. Can we confirm the written base, vesting schedule and any repayment conditions before I decide?" };
  });
  const scenarioManifestSha256 = sha256Hex(
    JSON.stringify([input.offerRevision, scenarios]),
  );

  return {
    belowFloor: yearOneTotalCompUsd < (input.floorUsd ?? 0),
    unanswered: scenarios.map(s => s.scenarioId).filter(id => !input.replies?.[id]),
    companyName,
    roleTitle,
    baseOfferUsd,
    equityAnnualUsd,
    signOnUsd,
    targetTotalCompUsd,
    competingOfferUsd,
    yearOneTotalCompUsd,
    steadyStateTotalCompUsd,
    anchorGapUsd,
    batnaUsd,
    batnaDeltaUsd,
    leverageState,
    recommendedCounter,
    scenarios,
    scenarioCount: scenarios.length,
    scenarioManifestSha256,
    degradedSlaMs: F54_DEGRADED_SLA_MS,
    withinDegradedSla: elapsedMs < F54_DEGRADED_SLA_MS,
    degradedFallbackUsed: degraded,
  };
}

const handlers = practice<CompNegotiationRoleplayRow, { readonly scenarioCount: number; readonly targetTotalCompUsd: number }, z.infer<typeof CreateCompNegotiationSchema>>({
  feature: F54_FEATURE_CODE,
  source: F54_EVENT_SOURCE,
  event: F54_EVENT_TYPE,
  schema: CreateCompNegotiationSchema,
  states: ["COUNTER_SENT", "ACCEPTED", "DECLINED"],
  roles: ["owner", "admin", "member"],
  repo: new PrismaCompNegotiationRoleplayRepository(),
  history: (scope, take, before) => prisma.prodCompNegotiationRoleplay.findMany({
    where: { ...scope, deletedAt: null, ...(before ? { id: { lt: before } } : {}) },
    orderBy: { id: "desc" }, take,
  }),
  project(input, degraded) {
    const start = performance.now();
    const round = simulateCompNegotiation(input, degraded, 0);
    const result = { ...round, withinDegradedSla: performance.now() - start < F54_DEGRADED_SLA_MS };
    const status = degraded ? "DEGRADED_FALLBACK" : "SIMULATED";
    return { result, status, units: 1, fields: {
      scenarioCount: result.scenarioCount,
      targetTotalCompUsd: result.targetTotalCompUsd,
    } };
  },
});

export const {
  list: handleF54List, create: handleF54Create, get: handleF54Get,
  patch: handleF54Patch, archive: handleF54Delete, stream: handleF54Stream,
} = handlers;

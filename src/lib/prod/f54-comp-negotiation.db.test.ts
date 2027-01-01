import { describe } from "vitest";
import { exercisePractice } from "@/test/practice";
import { handleF54List, handleF54Create, handleF54Patch, handleF54Get, handleF54Delete } from "./f54-comp-negotiation";

const VALID_PAYLOAD = {
  companyName: "Stripe",
  roleTitle: "Staff Software Engineer",
  baseOfferUsd: 210_000,
  equityAnnualUsd: 120_000,
  signOnUsd: 30_000,
  targetTotalCompUsd: 420_000,
  competingOfferUsd: 390_000,
  explodingDeadlineHours: 72,
  simulateDegraded: false,
};

exercisePractice(["/api/v2/interview_help_2_0/offer-comp-negotiation-roleplay", "/api/v2/prod/comp-negotiation"], VALID_PAYLOAD, {
  list: handleF54List,
  create: handleF54Create,
  get: handleF54Get,
  patch: handleF54Patch,
  archive: handleF54Delete,
});

describe("revised recruiter offer", () => {
  exercisePractice(["/api/v2/interview_help_2_0/offer-comp-negotiation-roleplay", "/api/v2/prod/comp-negotiation"], { ...VALID_PAYLOAD, exchanges: [{ scenario: "sign_on_bridge", askUsd: 390000, message: "Can we use a signing payment?" }] }, {
  list: handleF54List,
  create: handleF54Create,
  get: handleF54Get,
  patch: handleF54Patch,
  archive: handleF54Delete,
});
});

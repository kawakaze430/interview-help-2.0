import { exercisePractice } from "@/test/practice";
import { handleF57List, handleF57Create, handleF57Patch, handleF57Get, handleF57Delete } from "./f57-domain-case-study";

const VALID_PAYLOAD = {
  verticalPack: "PM_PRODUCT_SENSE" as const,
  caseId: "PM-01",
  candidateAnalysis:
    "Funnel analysis: cohort breakdown on iOS shows checkout drop. Run A/B experiment to protect retention and state the shipping fee tradeoff clearly.",
  elapsedMin: 20,
  simulateDegraded: false,
};

exercisePractice(["/api/v2/interview_help_2_0/domain-case-study-sim", "/api/v2/prod/domain-case-study"], VALID_PAYLOAD, {
  list: handleF57List,
  create: handleF57Create,
  get: handleF57Get,
  patch: handleF57Patch,
  archive: handleF57Delete,
});

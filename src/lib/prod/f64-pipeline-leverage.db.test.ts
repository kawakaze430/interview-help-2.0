import { exercisePractice } from "@/test/practice";
import { handleF64List, handleF64Create, handleF64Patch, handleF64Get, handleF64Delete } from "./f64-pipeline-leverage";

const VALID_PAYLOAD = {
  targetAlignmentWeekIso: "2027-01-20T00:00:00Z",
  loops: [
    {
      company: "Alpha Corp",
      stage: "OFFER" as const,
      expectedDecisionDateIso: "2027-01-15T00:00:00Z",
      offerDeadlineDateIso: "2027-01-18T00:00:00Z",
      priorityRank: 2,
    },
    {
      company: "Beta Labs",
      stage: "FINAL" as const,
      expectedDecisionDateIso: "2027-01-28T00:00:00Z",
      priorityRank: 1,
    },
  ],
  simulateDegraded: false,
};

exercisePractice(["/api/v2/interview_help_2_0/pipeline-leverage-offer-deadline-planner", "/api/v2/prod/pipeline-leverage"], VALID_PAYLOAD, {
  list: handleF64List,
  create: handleF64Create,
  get: handleF64Get,
  patch: handleF64Patch,
  archive: handleF64Delete,
});

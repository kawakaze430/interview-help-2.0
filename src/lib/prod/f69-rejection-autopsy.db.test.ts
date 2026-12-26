import { exercisePractice } from "@/test/practice";
import { handleF69List, handleF69Create, handleF69Patch, handleF69Get, handleF69Delete } from "./f69-rejection-autopsy";

const VALID_PAYLOAD = {
  companyName: "Acme Cloud Systems",
  stageReached: "SYSTEM_DESIGN" as const,
  rejectionFeedback:
    "Strong baseline, but system scalability and sharding trade-offs needed deeper latency metrics and better handling of concurrency edge cases.",
  debriefNotes: [
    "Interviewer probed idempotency and retry backoff during partial writes.",
    "Felt verbose before framing the core architecture; need clearer structure.",
  ],
  simulateDegraded: false,
};

exercisePractice(["/api/v2/interview_help_2_0/failed-interview-root-cause-autopsy", "/api/v2/prod/rejection-autopsy"], VALID_PAYLOAD, {
  list: handleF69List,
  create: handleF69Create,
  get: handleF69Get,
  patch: handleF69Patch,
  archive: handleF69Delete,
});

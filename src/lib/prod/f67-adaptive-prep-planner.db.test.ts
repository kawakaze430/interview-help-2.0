import { exercisePractice } from "@/test/practice";
import { handleF67List, handleF67Create, handleF67Patch, handleF67Get, handleF67Delete } from "./f67-adaptive-prep-planner";

const VALID_PAYLOAD = {
  targetRole: "Staff Backend Engineer",
  horizonDays: 14 as const,
  interviewDateIso: "2027-02-01T00:00:00Z",
  dailyMinutesBudget: 60,
  skippedDayIndices: [3, 7],
  gaps: [
    { topic: "Distributed Consensus", severity: "HIGH" as const, estimatedMinutes: 50 },
    { topic: "SQL Query Plans", severity: "MEDIUM" as const, estimatedMinutes: 40 },
  ],
  simulateDegraded: false,
};

exercisePractice(["/api/v2/interview_help_2_0/adaptive-7-14-30-day-loop-prep-planner", "/api/v2/prod/adaptive-prep-planner"], VALID_PAYLOAD, {
  list: handleF67List,
  create: handleF67Create,
  get: handleF67Get,
  patch: handleF67Patch,
  archive: handleF67Delete,
});

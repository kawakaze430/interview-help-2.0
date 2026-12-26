import { exercisePractice } from "@/test/practice";
import { handleF56List, handleF56Create, handleF56Patch, handleF56Get, handleF56Delete } from "./f56-weak-spot-scheduler";

const VALID_PAYLOAD = {
  interviewDateIso: "2026-12-28T16:00:00.000Z",
  drills: [
    {
      conceptId: "concept-sharding",
      title: "Consistent Hashing & Sharding",
      scorePct: 55,
      previousEasiness: 1.35,
      previousIntervalDays: 6,
      repetitions: 2,
      estimatedMinutes: 4,
    },
    {
      conceptId: "concept-star-conflict",
      title: "STAR Story: Cross-Team Conflict",
      scorePct: 68,
      previousEasiness: 2.5,
      previousIntervalDays: 1,
      repetitions: 1,
      estimatedMinutes: 3,
    },
    {
      conceptId: "concept-raft",
      title: "Raft Leader Election",
      scorePct: 88,
      previousEasiness: 2.5,
      previousIntervalDays: 6,
      repetitions: 2,
      estimatedMinutes: 4,
    },
    {
      conceptId: "concept-http-cache",
      title: "HTTP Caching Semantics",
      scorePct: 70,
      previousEasiness: 2.5,
      previousIntervalDays: 0,
      repetitions: 0,
      estimatedMinutes: 3,
    },
  ],
  simulateDegraded: false,
};

exercisePractice(["/api/v2/interview_help_2_0/spaced-repetition-weak-spot-scheduler", "/api/v2/prod/weak-spot-scheduler"], VALID_PAYLOAD, {
  list: handleF56List,
  create: handleF56Create,
  get: handleF56Get,
  patch: handleF56Patch,
  archive: handleF56Delete,
});

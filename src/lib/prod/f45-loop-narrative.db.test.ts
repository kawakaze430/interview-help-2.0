import { exercisePractice } from "@/test/practice";
import { handleF45List, handleF45Create, handleF45Patch, handleF45Get, handleF45Delete } from "./f45-loop-narrative";

const VALID_PAYLOAD = {
  loopKey: "staff-backend-loop-2026",
  rounds: [
    {
      roundNumber: 1,
      interviewerName: "Maya Lin",
      storyId: "star-db-sharding",
      storySummary:
        "Redesigned PostgreSQL sharding migration reducing checkout tail latency by forty percent",
      metricsUsed: ["p99 latency -40%"],
    },
    {
      roundNumber: 2,
      interviewerName: "David Okafor",
      storyId: "star-db-sharding",
      storySummary: "Repeated the database sharding migration win for checkout speed",
      metricsUsed: ["p99 latency -40%"],
    },
    {
      roundNumber: 3,
      interviewerName: "Priya Nair",
      storyId: "star-postgres-partition",
      storySummary:
        "Redesigned PostgreSQL sharding migration reducing checkout tail latency drastically",
      metricsUsed: ["throughput +2x"],
    },
  ],
  candidateStoryBank: [
    {
      storyId: "star-db-sharding",
      storySummary: "Redesigned PostgreSQL sharding migration reducing checkout tail latency",
      tags: ["scale"],
    },
    {
      storyId: "star-zero-downtime-auth",
      storySummary: "Built token rotation pipeline preventing session outages during key rotation",
      tags: ["security"],
    },
  ],
  simulateDegraded: false,
};

exercisePractice(["/api/v2/interview_help_2_0/multi-round-loop-narrative-threader", "/api/v2/prod/loop-narrative"], VALID_PAYLOAD, {
  list: handleF45List,
  create: handleF45Create,
  get: handleF45Get,
  patch: handleF45Patch,
  archive: handleF45Delete,
});

import { exercisePractice } from "@/test/practice";
import { handleF73List, handleF73Create, handleF73Patch, handleF73Get, handleF73Delete } from "./f73-async-video-booth";

const VALID_PAYLOAD = {
  promptText: "Tell me about a time you resolved a critical production outage under tight pressure.",
  prepSeconds: 30,
  recordSeconds: 120,
  singleTakeEnforced: true as const,
  actualDurationSec: 95,
  transcript:
    "In our previous situation our checkout API spiked to 500ms latency. My task was to restore stability quickly. First I designed and implemented a Redis caching layer and led the rollback plan. As a result error rates dropped 98% and we saved $120k per day with latency down to 45ms.",
  simulateDegraded: false,
};

exercisePractice(["/api/v2/interview_help_2_0/async-one-way-video-screen-booth", "/api/v2/prod/async-video-booth"], VALID_PAYLOAD, {
  list: handleF73List,
  create: handleF73Create,
  get: handleF73Get,
  patch: handleF73Patch,
  archive: handleF73Delete,
});

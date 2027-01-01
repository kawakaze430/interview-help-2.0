import { describe } from "vitest";
import { exercisePractice } from "@/test/practice";
import { evaluateExecAmbiguityDrill, handleF53List, handleF53Create, handleF53Patch, handleF53Get, handleF53Delete } from "./f53-exec-ambiguity-drill";

const STRONG_PAYLOAD = {
  levelBand: "L7_PRINCIPAL" as const,
  promptText: "Our enterprise platform growth stalled; redesign the org and H2 roadmap.",
  clarifyingQuestions: [
    "What are the explicit scope boundaries, budget constraint, and target KPI baseline?",
    "Which executive stakeholders own the final decision and what timeline deadline applies?",
    "What are our non-goals for v1 and acceptable reliability vs. latency trade-offs?",
  ],
  proposedStrategy:
    "Phase H2 around customer retention metrics, weigh buy vs build cost and blast radius trade-offs, mitigate technical debt with reversible pilots, and align org ownership via RACI with finance and VP stakeholders.",
  simulateDegraded: false,
};

exercisePractice(["/api/v2/interview_help_2_0/staff-exec-ambiguity-probe-drills", "/api/v2/prod/exec-ambiguity-drill"], STRONG_PAYLOAD, {
  list: handleF53List,
  create: handleF53Create,
  get: handleF53Get,
  patch: handleF53Patch,
  archive: handleF53Delete,
});

describe("a saved executive follow-up", () => {
  const probe = evaluateExecAmbiguityDrill(STRONG_PAYLOAD, false, 0).followUpProbes[0];
  exercisePractice(["/api/v2/interview_help_2_0/staff-exec-ambiguity-probe-drills", "/api/v2/prod/exec-ambiguity-drill"], { ...STRONG_PAYLOAD, turns: [{ probe, answer: "Run a pilot with two teams." }] }, {
  list: handleF53List,
  create: handleF53Create,
  get: handleF53Get,
  patch: handleF53Patch,
  archive: handleF53Delete,
});
});

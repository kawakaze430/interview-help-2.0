import { exercisePractice } from "@/test/practice";
import { handleF76List, handleF76Create, handleF76Patch, handleF76Get, handleF76Delete } from "./f76-culture-signal-tracker";

const VALID_PAYLOAD = {
  companies: [
    {
      companyName: "Acme Cloud",
      interviewerResponses: [
        { question: "How are incidents handled?", answer: "Blameless postmortems", signal: "GREEN" as const },
        { question: "What is on-call load?", answer: "2 pages per week", signal: "YELLOW" as const },
      ],
    },
    {
      companyName: "Beacon AI",
      interviewerResponses: [
        { question: "How are promotions decided?", answer: "Clear rubric & peer panel", signal: "GREEN" as const },
        { question: "How is scope protected?", answer: "Written RFCs and buffer", signal: "GREEN" as const },
      ],
    },
    {
      companyName: "Cobalt Fin",
      interviewerResponses: [
        { question: "Work-life balance?", answer: "Frequent weekend launches", signal: "RED" as const },
        { question: "Manager tenure?", answer: "3 managers in 12 months", signal: "RED" as const },
      ],
    },
    {
      companyName: "Delta Ops",
      interviewerResponses: [
        { question: "Learning budget?", answer: "$2500/yr conference fund", signal: "GREEN" as const },
        { question: "Tech debt allocation?", answer: "Ad-hoc only", signal: "YELLOW" as const },
      ],
    },
    {
      companyName: "Echo Data",
      interviewerResponses: [
        { question: "Deployment frequency?", answer: "Daily with canary", signal: "GREEN" as const },
        { question: "Burnout policy?", answer: "No formal recovery days", signal: "RED" as const },
      ],
    },
  ],
  simulateDegraded: false,
};

exercisePractice(["/api/v2/interview_help_2_0/reverse-interview-culture-signal-tracker", "/api/v2/prod/culture-signal-tracker"], VALID_PAYLOAD, {
  list: handleF76List,
  create: handleF76Create,
  get: handleF76Get,
  patch: handleF76Patch,
  archive: handleF76Delete,
});

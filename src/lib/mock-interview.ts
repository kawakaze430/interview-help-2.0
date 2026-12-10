import { z } from "zod";

export const INTERVIEW_QUESTION_LIMIT = 5;
export const INTERVIEW_ANSWER_LIMIT = 2_000;

export const interviewQuestionSchema = z.string().trim().min(1).max(500);
const turnSchema = z.object({
  question: interviewQuestionSchema,
  answer: z.string().trim().min(1).max(INTERVIEW_ANSWER_LIMIT),
});

export const interviewTranscriptSchema = z.array(turnSchema).max(INTERVIEW_QUESTION_LIMIT);
export type InterviewTurn = z.infer<typeof turnSchema>;

export const INTERVIEW_CRITERIA = [
  { key: "clarity", label: "Clarity" },
  { key: "star", label: "STAR structure" },
  { key: "impact", label: "Quantified impact" },
] as const;

const assessmentSchema = z.object({
  score: z.number().int().min(0).max(100),
  feedback: z.string().trim().min(1).max(500),
});

export const interviewAssessmentsSchema = z.object({
  clarity: assessmentSchema,
  star: assessmentSchema,
  impact: assessmentSchema,
});

export const STAR_STEPS = [
  { key: "situation", label: "Situation", prompt: "Describe the context for the example." },
  { key: "task", label: "Task", prompt: "Explain what you were responsible for." },
  { key: "action", label: "Action", prompt: "Describe what you personally did." },
  { key: "result", label: "Result", prompt: "Add the outcome and a number you can verify, if available." },
] as const;

type StarStep = (typeof STAR_STEPS)[number]["key"];

export type InterviewScorecard = {
  assessments: z.infer<typeof interviewAssessmentsSchema>;
  example: { question: string; source: string | null; lines: Partial<Record<StarStep, string>> };
};

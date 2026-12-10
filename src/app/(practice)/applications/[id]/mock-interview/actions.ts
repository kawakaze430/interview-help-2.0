"use server";

import { z } from "zod";

import { action, ActionError } from "@/lib/action";
import { getAiProvider, AiError } from "@/lib/ai";
import { isAiConfigured } from "@/lib/ai/config";
import { loadTaskOptions } from "@/lib/ai/task-options";
import { askMockInterviewQuestion, evaluateMockInterview, type InterviewInput } from "@/lib/ai/tasks/mock-interview";
import type { Task } from "@/lib/ai/tasks/prompt-parts";
import { extractedOf } from "@/lib/application-data";
import { profileOfApplication } from "@/lib/frozen-copy";
import { INTERVIEW_QUESTION_LIMIT, interviewTranscriptSchema, type InterviewTurn } from "@/lib/mock-interview";
import { prisma } from "@/lib/prisma";

const input = z.object({ id: z.string().min(1).max(128), transcript: interviewTranscriptSchema });

async function runInterviewTask<T>(id: string, transcript: InterviewTurn[], task: Task<InterviewInput, T>) {
  const application = await prisma.application.findUnique({
    where: { id },
    select: {
      title: true, role: true, company: true, location: true, mode: true, salary: true, language: true,
      postingText: true, extracted: true, profileId: true, frozen: true,
    },
  });
  if (!application) throw new ActionError("That application no longer exists.");
  if (!application.postingText.trim()) throw new ActionError("This application needs a saved job posting for interview practice.");
  if (!(await isAiConfigured())) throw new ActionError("Choose an AI provider in Settings before starting a mock interview.");

  try {
    const [provider, options, profile] = await Promise.all([
      getAiProvider(),
      loadTaskOptions(),
      profileOfApplication(application.frozen, application.profileId),
    ]);
    const job = extractedOf(application);
    const { data } = await task(
      provider,
      { profile, job, posting: application.postingText, transcript },
      { ...options, language: application.language || options.language || job.language },
    );
    return data;
  } catch (error) {
    if (error instanceof AiError) throw new ActionError(error.message);
    throw error;
  }
}

export const nextInterviewQuestion = action(input, async ({ id, transcript }) => {
  if (transcript.length >= INTERVIEW_QUESTION_LIMIT) throw new ActionError("This interview is ready for a scorecard.");
  return runInterviewTask(id, transcript, askMockInterviewQuestion);
});

export const finishMockInterview = action(input, async ({ id, transcript }) => {
  if (transcript.length === 0) throw new ActionError("Answer at least one question before asking for a scorecard.");
  return runInterviewTask(id, transcript, evaluateMockInterview);
});

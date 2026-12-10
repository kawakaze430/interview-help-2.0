import { afterAll, beforeEach, describe, expect, it, vi } from "vitest";

import { MockProvider } from "@/lib/ai/providers/mock";
import { INTERVIEW_ANSWER_LIMIT, INTERVIEW_QUESTION_LIMIT } from "@/lib/mock-interview";
import { createTestClient, resetDatabase, TEST_PROFILE_ID } from "@/test/db";

import { finishMockInterview, nextInterviewQuestion } from "./actions";

const db = vi.hoisted(() => ({ client: undefined as ReturnType<typeof createTestClient> | undefined }));
const auth = vi.hoisted(() => ({ signedIn: true, configured: true, provider: undefined as MockProvider | undefined }));
vi.mock("@/lib/prisma", async () => {
  const { createTestClient } = await import("@/test/db");
  db.client = createTestClient();
  return { prisma: db.client };
});
vi.mock("@/lib/auth/session", () => ({ getSession: async () => auth.signedIn ? {} : null }));
vi.mock("@/lib/ai/config", () => ({ isAiConfigured: async () => auth.configured }));
vi.mock("@/lib/ai", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/ai")>(),
  getAiProvider: async () => auth.provider,
}));
vi.mock("@/lib/ai/task-options", () => ({ loadTaskOptions: async () => ({ creativity: "BALANCED", strict: true, language: null }) }));

const prisma = () => db.client!;
const id = "practice";
const question = "How did you apply accessibility in your design?";
const turn = { question, answer: "I tested the forms with users." };

beforeEach(async () => {
  await resetDatabase(prisma());
  auth.signedIn = true;
  auth.configured = true;
  auth.provider = new MockProvider({ reply: () => ({ question }) });
  await prisma().application.create({
    data: { id, profileId: TEST_PROFILE_ID, role: "Designer", postingText: "Seeking a designer with accessibility experience." },
  });
});
afterAll(() => prisma().$disconnect());

describe("mock interview actions", () => {
  it("uses the saved application without writing practice content to it", async () => {
    const before = await prisma().application.findUniqueOrThrow({ where: { id } });
    expect(await nextInterviewQuestion({ id, transcript: [] })).toEqual({ ok: true, data: question });
    expect(auth.provider!.calls[0].messages[0].content).toContain(before.postingText);
    expect(await prisma().application.findUniqueOrThrow({ where: { id } })).toEqual(before);
  });

  it("requires sign-in and a saved posting", async () => {
    auth.signedIn = false;
    expect(await nextInterviewQuestion({ id, transcript: [] })).toMatchObject({ ok: false });
    auth.signedIn = true;
    await prisma().application.update({ where: { id }, data: { postingText: "" } });
    expect(await nextInterviewQuestion({ id, transcript: [] })).toMatchObject({ ok: false, error: expect.stringContaining("saved job posting") });
    expect(auth.provider!.calls).toHaveLength(0);
  });

  it("validates turn counts and answer lengths before calling the provider", async () => {
    expect(await nextInterviewQuestion({ id, transcript: Array.from({ length: INTERVIEW_QUESTION_LIMIT }, () => turn) })).toMatchObject({ ok: false });
    expect(await nextInterviewQuestion({ id, transcript: [{ ...turn, answer: "x".repeat(INTERVIEW_ANSWER_LIMIT + 1) }] })).toMatchObject({ ok: false });
    expect(await finishMockInterview({ id, transcript: [] })).toMatchObject({ ok: false });
    expect(auth.provider!.calls).toHaveLength(0);
  });

  it("returns a scorecard for submitted answers", async () => {
    const assessment = { score: 65, feedback: "Explain which changes the tests led to." };
    auth.provider = new MockProvider({ reply: () => ({
      assessments: { clarity: assessment, star: assessment, impact: assessment },
      example: { turn: 1, source: null, situation: null, task: null, action: null, result: null },
    }) });
    expect(await finishMockInterview({ id, transcript: [turn] })).toMatchObject({ ok: true, data: { example: { question, source: null } } });
    expect(auth.provider.calls[0].messages[0].content).toContain(turn.answer);
  });
});

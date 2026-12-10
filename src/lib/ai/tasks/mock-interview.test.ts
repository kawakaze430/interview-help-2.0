import { zodResponseFormat } from "openai/helpers/zod";
import { describe, expect, it } from "vitest";

import { extractedOf } from "@/lib/application-data";
import { demoProfile } from "@/lib/demo-profile";

import { MockProvider } from "../providers/mock";
import { askMockInterviewQuestion, evaluateMockInterview } from "./mock-interview";
import type { TaskOptions } from "./prompt-parts";

const options: TaskOptions = { creativity: "BALANCED", strict: false, language: "English" };
const job = extractedOf({ extracted: null, title: "Product Designer", role: "Product Designer", company: "Ledgerly", mode: "", location: "", salary: "", language: "English" });
const question = "How did you run user research?";
const answer = "I ran five sessions and compared the observations.";
const fixture = () => {
  const profile = demoProfile();
  profile.experience = [{ ...profile.experience[0], role: "Product Designer", company: "Acme", bullets: "Ran 5 interviews.\nReduced checkout time by 12%." }];
  return { profile, job, posting: "Ledgerly is hiring a Product Designer who can run user research.", transcript: [{ question, answer }] };
};

const model = (response: unknown) => new MockProvider({ reply: () => response });
const assessment = { score: 70, feedback: "Explain what you did with the findings." };
const assessments = { clarity: assessment, star: assessment, impact: assessment };

describe("mock interview questions", () => {
  it("uses the saved posting and prior answer without sending contact fields", async () => {
    const input = fixture();
    const next = "How did you compare the observations from those five sessions?";
    const provider = model({ question: next });
    await expect(askMockInterviewQuestion(provider, input, options)).resolves.toMatchObject({ data: next });
    const call = provider.calls[0];
    const prompt = call.messages[0].content;
    expect(prompt).toContain(input.posting);
    expect(prompt).toContain(answer);
    expect(prompt).toContain("Ran 5 interviews.");
    expect(prompt).not.toContain(input.profile.basics.email);
    expect(call.system).toContain("candidate statements rather than verified facts");
    expect(() => zodResponseFormat(call.json!.schema as never, call.json!.name)).not.toThrow();
  });

  it("rejects a repeat and a question with an unsupported metric", async () => {
    for (const value of ["How did you run user research", "What led to a 99% improvement in checkout time?"]) {
      await expect(askMockInterviewQuestion(model({ question: value }), fixture(), options)).rejects.toMatchObject({ kind: "invalid-output" });
    }
  });
});

describe("mock interview evaluation", () => {
  it("builds a STAR example only from the selected profile role", async () => {
    const provider = model({ assessments, example: { turn: 1, source: 1, situation: null, task: null, action: 1, result: 2 } });
    const { data } = await evaluateMockInterview(provider, fixture(), options);
    expect(data).toEqual({
      assessments,
      example: {
        question,
        source: "Product Designer · Acme",
        lines: { action: "Ran 5 interviews.", result: "Reduced checkout time by 12%." },
      },
    });
    const schema = provider.calls[0].json!;
    expect(() => zodResponseFormat(schema.schema as never, schema.name)).not.toThrow();
  });

  it("drops duplicate and invalid evidence references and falls back to an answered question", async () => {
    const provider = model({ assessments, example: { turn: 80, source: 1, situation: 80, task: null, action: 1, result: 1 } });
    const { data } = await evaluateMockInterview(provider, fixture(), options);
    expect(data.example).toMatchObject({ question, lines: { action: "Ran 5 interviews." } });
    expect(data.example.lines).not.toHaveProperty("result");
    expect(data.example.lines).not.toHaveProperty("situation");
  });

  it("keeps feedback from attributing an invented result to the candidate", async () => {
    const impact = { score: 40, feedback: "You improved conversion by 80%." };
    const provider = model({ assessments: { ...assessments, impact }, example: { turn: 1, source: null, situation: null, task: null, action: null, result: null } });
    const { data } = await evaluateMockInterview(provider, fixture(), options);
    expect(data.assessments.impact.score).toBe(40);
    expect(data.assessments.impact.feedback).not.toContain("80%");
    expect(data.assessments.clarity).toEqual(assessment);
  });
});

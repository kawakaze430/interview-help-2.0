import { act, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, expect, it, vi } from "vitest";

import { copyText } from "@/lib/copy-text";

import { finishMockInterview, nextInterviewQuestion } from "./actions";
import { MockInterview } from "./practice";

vi.mock("./actions", () => ({ finishMockInterview: vi.fn(), nextInterviewQuestion: vi.fn() }));
vi.mock("@/lib/copy-text", () => ({ copyText: vi.fn(async () => true) }));

const question = "How did you test an accessible form?";
const followUp = "Which change did those tests lead to?";
const assessment = { score: 70, feedback: "Explain the outcome." };
const example = { question, source: "Design project", lines: { action: "Tested a form with 5 users." } };

beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(nextInterviewQuestion).mockResolvedValue({ ok: true, data: question });
  vi.mocked(finishMockInterview).mockResolvedValue({
    ok: true,
    data: { assessments: { clarity: assessment, star: assessment, impact: assessment }, example },
  });
  vi.mocked(copyText).mockResolvedValue(true);
});

afterEach(() => vi.unstubAllGlobals());

async function start() {
  const user = userEvent.setup();
  render(<MockInterview id="saved" locale="en-GB" />);
  expect(nextInterviewQuestion).not.toHaveBeenCalled();
  await user.click(screen.getByRole("button", { name: "Start practice" }));
  await screen.findByRole("heading", { name: question });
  return user;
}

it("keeps the conversation, scores submitted answers, and copies the transcript", async () => {
  const user = await start();
  vi.mocked(nextInterviewQuestion).mockResolvedValueOnce({ ok: true, data: followUp });
  const answer = "I tested it with five users.";
  await user.type(screen.getByRole("textbox", { name: "Your answer" }), answer);
  await user.click(screen.getByRole("button", { name: "Submit answer" }));
  expect(nextInterviewQuestion).toHaveBeenLastCalledWith({ id: "saved", transcript: [{ question, answer }] });
  expect(await screen.findByRole("heading", { name: followUp })).toHaveFocus();

  await user.click(screen.getByRole("button", { name: "Finish and get scorecard" }));
  expect(finishMockInterview).toHaveBeenCalledWith({ id: "saved", transcript: [{ question, answer }] });
  expect(await screen.findByRole("heading", { name: "Interview scorecard" })).toHaveFocus();
  expect(screen.getByText("Quantified impact")).toBeVisible();
  expect(screen.getByText(example.lines.action)).toBeVisible();

  await user.click(screen.getByRole("button", { name: "Copy transcript" }));
  expect(copyText).toHaveBeenCalledWith(`1. Interviewer: ${question}\nYou: ${answer}`);
  expect(await screen.findByText("Transcript copied.")).toBeVisible();
});

it("keeps an answer editable when a request fails", async () => {
  const user = await start();
  vi.mocked(nextInterviewQuestion).mockResolvedValueOnce({ ok: false, error: "Try again." });
  const answer = screen.getByRole("textbox", { name: "Your answer" });
  await user.type(answer, "My example");
  await user.click(screen.getByRole("button", { name: "Submit answer" }));
  expect(await screen.findByRole("alert")).toHaveTextContent("Try again.");
  expect(answer).toHaveValue("My example");
  expect(answer).not.toHaveAttribute("readonly");
});

it("uses on-device transcription and leaves the result editable before submission", async () => {
  const started = vi.fn<(active: LocalSpeech) => void>();
  class LocalSpeech {
    static available = vi.fn(async () => "available");
    get processLocally() { return this.local; }
    set processLocally(value: boolean) { this.local = value; }

    private local = false;
    lang = "";
    onresult?: (event: { results: { transcript: string }[][] }) => void;
    onend?: () => void;
    start() { started(this); }
    abort() {}
  }

  vi.stubGlobal("SpeechRecognition", LocalSpeech);
  const user = await start();
  await user.click(screen.getByRole("button", { name: "Use microphone" }));
  await waitFor(() => expect(started).toHaveBeenCalledOnce());
  const [active] = started.mock.calls[0];
  expect(LocalSpeech.available).toHaveBeenCalledWith({ langs: ["en-GB"], processLocally: true });
  expect(active.processLocally).toBe(true);
  act(() => {
    active.onresult?.({ results: [[{ transcript: "I tested a form." }]] });
    active.onend?.();
  });
  expect(screen.getByRole("textbox", { name: "Your answer" })).toHaveValue("I tested a form.");
  expect(nextInterviewQuestion).toHaveBeenCalledOnce();
});

it("keeps the text flow available when on-device speech is missing", async () => {
  vi.stubGlobal("SpeechRecognition", undefined);
  vi.stubGlobal("webkitSpeechRecognition", undefined);
  const user = await start();
  await user.click(screen.getByRole("button", { name: "Use microphone" }));
  expect(await screen.findByText(/On-device speech is unavailable/)).toBeVisible();
  await user.type(screen.getByRole("textbox", { name: "Your answer" }), "My example");
  expect(screen.getByRole("button", { name: "Submit answer" })).toBeEnabled();
});

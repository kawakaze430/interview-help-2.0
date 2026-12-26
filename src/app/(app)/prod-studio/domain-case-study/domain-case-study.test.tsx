import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Workspace from "./case-player";

afterEach(() => { vi.unstubAllGlobals(); });

it("answers are locked until the timer starts", async () => {
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null }));
  vi.stubGlobal("fetch", api);
  render(<Workspace catalog={[{ caseId: "PM-01", pack: "PM_PRODUCT_SENSE", title: "Launch", prompt: "Evaluate a launch", difficulty: "standard", durationMin: 20, exhibits: [] }]}/>);
  await screen.findByText("No saved entries yet.");
  const field = screen.getByLabelText("Your recommendation");
  expect(field).toBeDisabled();
  fireEvent.click(screen.getByText("Start timer"));
  expect(screen.getByRole("timer")).toHaveTextContent("20:00");
  expect(field).toBeEnabled();
  fireEvent.change(field, { target: { value: "Start with a cohort split." } });
  expect(field).toHaveValue("Start with a cohort split.");
  expect(api).toHaveBeenCalledTimes(1);
});

it("keeps the answer at expiry and grades it with the full elapsed time", async () => {
  const item = { caseId: "PM-01", pack: "PM_PRODUCT_SENSE" as const, title: "Launch", prompt: "Evaluate a launch",
    difficulty: "standard" as const, durationMin: 1, exhibits: [] };
  const answer = "First, group by cohort.";
  const row = { id: "attempt", version: 1, status: "GRADED", updatedAt: "2030-04-20", degradedFallbackUsed: false,
    input: { verticalPack: item.pack, caseId: item.caseId, candidateAnalysis: answer, elapsedMin: 1 },
    result: { selectedCase: item, rubricScorePct: 70, structureScorePct: 50, timerRemainingMin: 0, matchedKeywords: ["cohort"],
      missingKeywords: [], rubricVersion: "v1", citedEvidence: [{ term: "cohort", quote: answer }] } };
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null })).mockResolvedValueOnce(Response.json(row));
  vi.stubGlobal("fetch", api);
  render(<Workspace catalog={[item]}/>);
  await screen.findByText("No saved entries yet.");
  const field = screen.getByLabelText("Your recommendation");
  try {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    fireEvent.click(screen.getByText("Start timer"));
    fireEvent.change(field, { target: { value: answer } });
    act(() => { vi.advanceTimersByTime(60000); });
    expect(screen.getByRole("timer")).toHaveTextContent("Time up");
    expect(field).toBeDisabled();
    expect(field).toHaveValue(answer);
  } finally { vi.useRealTimers(); }
  fireEvent.click(screen.getByText("Grade attempt"));
  await screen.findByText("Launch · 70%");
  expect(JSON.parse(api.mock.calls[1][1].body)).toMatchObject({ candidateAnalysis: answer, elapsedMin: 1 });
  expect(screen.getByText("Revisit · No missing terms")).toBeVisible();
  expect(screen.getByText("Time left · 0 minutes")).toBeVisible();
});

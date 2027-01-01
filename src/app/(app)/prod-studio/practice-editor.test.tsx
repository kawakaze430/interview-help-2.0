import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import LoopNarrative from "./loop-narrative/page";

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });

const row = {
  id: "row", updatedAt: new Date().toISOString(), status: "ANALYZED", version: 1,
  input: { loopKey: "first-loop", rounds: [{ roundNumber: 1, interviewerName: "Jo", storyId: "s", storySummary: "Resolved outage", metricsUsed: [] }], candidateStoryBank: [] },
  result: { duplicateWarningCnt: 0, uniqueStoriesUsed: 1, roundsCovered: [1], duplicateWarnings: [], reusedMetrics: [], suggestedFreshStories: [] },
  degradedFallbackUsed: false,
};
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const input = (name: string, value: string) => fireEvent.change(screen.getByLabelText(name), { target: { value } });

it("handles history failures, ambiguous creates, stale saves and archive confirmation", async () => {
  const api = vi.fn().mockRejectedValueOnce(Error("offline"))
    .mockResolvedValueOnce(Response.json({ items: [], next: null }))
    .mockRejectedValueOnce(Error("interrupted")).mockResolvedValueOnce(Response.json(row))
    .mockResolvedValueOnce(Response.json({}, { status: 409 }))
    .mockResolvedValueOnce(Response.json({ items: [row], next: null }))
    .mockResolvedValueOnce(Response.json({ ...row, version: 2, degradedFallbackUsed: true }))
    .mockResolvedValueOnce(Response.json({ id: row.id, deleted: true }));
  vi.stubGlobal("fetch", api);
  vi.spyOn(window, "confirm").mockReturnValue(true);
  render(<LoopNarrative />);
  expect(await screen.findByRole("alert")).toHaveTextContent(/history/);
  click("Reload saved work");
  await screen.findByText("No saved entries yet.");
  input("Loop ID", "first-loop");
  input("Interviewer", "Jo");
  input("Story ID", "s");
  input("Story summary", "Resolved outage");
  input("Metrics, one per line", "99%");
  click("Add round");
  fireEvent.change(screen.getAllByLabelText("Story ID")[1], { target: { value: "s" } });
  expect(screen.getByText(/Already used/)).toBeVisible();
  fireEvent.click(screen.getAllByText("Remove story")[1]);
  click("Compare rounds");
  await screen.findByText(/interrupted/);
  click("Compare rounds");
  await screen.findByText("Saved revision 1.");
  expect(api.mock.calls[2][1].headers["Idempotency-Key"]).toBe(api.mock.calls[3][1].headers["Idempotency-Key"]);
  click("Save revision");
  await screen.findByText(/stale/);
  click("Reload saved work");
  await waitFor(() => expect(screen.getByRole("button", { name: /first-loop/ })).toBeEnabled());
  click(/first-loop/);
  click("Save revision");
  await screen.findByText(/Limited analysis/);
  click("Archive");
  expect(await screen.findByText("Archived.")).toBeInTheDocument();
});

it("paginates, opens a saved draft and discards local edits only after confirmation", async () => {
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: "cursor" }))
    .mockResolvedValueOnce(Response.json({ items: [row], next: null })));
  vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
  render(<LoopNarrative />);
  await screen.findByText("Earlier entries");
  click("Earlier entries");
  await screen.findByText("first-loop · Jo");
  click(/first-loop/);
  input("Loop ID", "edited");
  click("New entry");
  expect(screen.getByLabelText("Loop ID")).toHaveValue("edited");
  click("New entry");
  expect(screen.getByLabelText("Loop ID")).toHaveValue("");
});

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Workspace from "./workspace";

afterEach(() => { vi.unstubAllGlobals(); });

it("choosing a different debrief resets the previous feedback", async () => {
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null }));
  vi.stubGlobal("fetch", api);
  render(<Workspace sources={[{ id: "a1", company: "Orchard", label: "Orchard role", notes: ["Weak evidence"] }]}/>);
  await screen.findByText("No saved entries yet.");
  fireEvent.change(screen.getByLabelText("Feedback received"), { target: { value: "Earlier feedback" } });
  fireEvent.click(screen.getByText("Orchard role"));
  expect(screen.getByLabelText("Company")).toHaveValue("Orchard");
  expect(screen.getByLabelText(/Your debrief/)).toHaveValue("Weak evidence");
  expect(screen.getByLabelText("Feedback received")).toHaveValue("");
  expect(api).toHaveBeenCalledTimes(1);
});

it("prevents scheduling from stale approvals when a candidate starts editing the feedback", async () => {
  const gap = { gapId: "g1", category: "CLARITY", evidenceSource: "DEBRIEF_NOTES", excerpt: "I rushed." };
  const drill = { drillId: "d1", drillPrompt: "Rehearse the explanation" };
  const row = { id: "review", status: "REVIEWED", version: 2, updatedAt: "2030-04-20", degradedFallbackUsed: false,
    input: { companyName: "Orchard", stageReached: "SYSTEM_DESIGN", rejectionFeedback: "Slow down your answer.",
      debriefNotes: ["I rushed."], approved: ["d1"], interviewDateIso: "2035-04-20T00:00:00.000Z" },
    result: { linkedGapsCount: 1, gaps: [gap], recoveryDrills: [drill], approvedDrills: [drill] } };
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [row], next: null }));
  vi.stubGlobal("fetch", api);
  render(<Workspace sources={[]} />);
  fireEvent.click(await screen.findByRole("button", { name: /Orchard/ }));
  expect(screen.getByText("Your notes · I rushed.")).toBeVisible();
  expect(screen.getByText("Queue approved drills")).toBeEnabled();
  const selected = screen.getByLabelText("Practice this drill");
  expect(selected).toBeChecked();
  fireEvent.click(selected);
  expect(selected).not.toBeChecked();
  expect(screen.queryByText("Queue approved drills")).not.toBeInTheDocument();
  fireEvent.click(selected);
  fireEvent.change(screen.getByLabelText("Feedback received"), { target: { value: "Discuss tradeoffs." } });
  expect(screen.queryByLabelText("Practice this drill")).not.toBeInTheDocument();
  expect(screen.getByText(/recheck the evidence/)).toBeVisible();
  expect(api).toHaveBeenCalledTimes(1);
});

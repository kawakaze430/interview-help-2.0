import { webcrypto } from "node:crypto";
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

function approvedReview(interviewDateIso: string) {
  const drill = { drillId: "d1", drillPrompt: "Explain a performance budget" };
  return {
    id: "decision", status: "REVIEWED", version: 4, updatedAt: "2030-04-20", degradedFallbackUsed: false,
    input: { companyName: "Alder", stageReached: "SYSTEM_DESIGN", rejectionFeedback: "Discuss latency in more depth.",
      debriefNotes: ["No clear budget."], approved: ["d1"], interviewDateIso },
    result: { linkedGapsCount: 1, gaps: [{ gapId: "g1", category: "SCALING", evidenceSource: "REJECTION_FEEDBACK",
      excerpt: "Discuss latency in more depth." }], recoveryDrills: [drill], approvedDrills: [drill] },
  };
}

it("retries a lost scheduler response with the same key and no private interview notes", async () => {
  vi.stubGlobal("crypto", webcrypto);
  const row = approvedReview("2099-04-20T00:00:00.000Z");
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [row], next: null }))
    .mockRejectedValueOnce(new Error("Connection lost"))
    .mockResolvedValueOnce(Response.json({ id: "schedule-id", idempotentReplay: true }));
  vi.stubGlobal("fetch", api);
  render(<Workspace sources={[]} />);
  fireEvent.click(await screen.findByRole("button", { name: /Alder/ }));
  const queue = screen.getByText("Queue approved drills");
  fireEvent.click(queue);
  expect(queue).toBeDisabled();
  await screen.findByText(/Could not confirm the schedule/);
  fireEvent.click(queue);
  const link = await screen.findByRole("link", { name: "Open scheduled reviews" });
  expect(link).toHaveAttribute("href", "/prod-studio/weak-spot-scheduler");
  expect(api).toHaveBeenCalledTimes(3);
  const [url, first] = api.mock.calls[1];
  const retry = api.mock.calls[2][1];
  expect(url).toBe("/api/v2/prod/weak-spot-scheduler");
  expect(first.headers["Idempotency-Key"]).toMatch(/^recovery-[0-9a-f]{64}$/);
  expect(retry.headers["Idempotency-Key"]).toBe(first.headers["Idempotency-Key"]);
  expect(retry.body).toBe(first.body);
  expect(JSON.parse(first.body)).toEqual({ interviewDateIso: row.input.interviewDateIso,
    drills: [{ conceptId: "d1", title: "Explain a performance budget", scorePct: 0, estimatedMinutes: 3 }] });
});

it("requires a new saved date before scheduling an old review", async () => {
  const row = approvedReview("2020-04-20T00:00:00.000Z");
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [row], next: null }));
  vi.stubGlobal("fetch", api);
  render(<Workspace sources={[]} />);
  fireEvent.click(await screen.findByRole("button", { name: /Alder/ }));
  fireEvent.click(screen.getByText("Queue approved drills"));
  expect(screen.getByRole("alert")).toHaveTextContent("Choose and save a future interview date.");
  fireEvent.change(screen.getByLabelText("Next interview"), { target: { value: "" } });
  fireEvent.click(screen.getByText("Save revision"));
  expect(screen.getByRole("alert")).toHaveTextContent("Set a date before scheduling.");
  expect(screen.queryByText("Queue approved drills")).not.toBeInTheDocument();
  expect(api).toHaveBeenCalledTimes(1);
});

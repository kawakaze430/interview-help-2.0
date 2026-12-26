import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Workspace from "./workspace";

afterEach(() => { vi.unstubAllGlobals(); });

it("changing the horizon clears unavailable days and allows importing weak topics", async () => {
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null }));
  vi.stubGlobal("fetch", api);
  render(<Workspace topics={["Locks", "Queues"]} occupied={["2030-01-05"]} today="2030-01-03"/>);
  await screen.findByText("No saved entries yet.");
  fireEvent.click(screen.getByText("Locks"));
  expect(screen.getByLabelText("Topic")).toHaveValue("Locks");
  fireEvent.click(screen.getByLabelText("Skip day 2"));
  fireEvent.change(screen.getByLabelText("Planning days"), { target: { value: "14" } });
  expect(screen.getByLabelText("Skip day 2")).not.toBeChecked();
  expect(screen.getByLabelText("Skip day 14")).toBeVisible();
  fireEvent.change(screen.getByLabelText("Interview date"), { target: { value: "2030-01-15" } });
  fireEvent.click(screen.getByText("Skip past and booked days"));
  expect(screen.getByLabelText("Skip day 5")).toBeChecked();
  expect(screen.getByLabelText("Skip day 2")).toBeChecked();
  expect(screen.getByLabelText("Skip day 3")).not.toBeChecked();
  expect(api).toHaveBeenCalledTimes(1);
});

it("keeps completed sessions fixed through a rebalance and unlocks them when corrected", async () => {
  const date = "2030-01-01T00:00:00.000Z";
  const session = { dayNumber: 1, focusTopic: "Topology", allocatedMinutes: 35 };
  const row = { id: "calendar", status: "PLANNED", version: 2, updatedAt: date, degradedFallbackUsed: false,
    input: { targetRole: "Infrastructure", interviewDateIso: "2030-01-08T00:00:00.000Z", horizonDays: 7,
      dailyMinutesBudget: 50, skippedDayIndices: [], gaps: [{ topic: "Topology", severity: "HIGH", estimatedMinutes: 35 }] },
    result: { schedule: [{ ...session, dateIso: date }], scheduledDaysCount: 1, rebalancedDaysCount: 0 } };
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [row], next: null }))
    .mockResolvedValueOnce(Response.json({ ...row, input: { ...row.input, completed: [session] }, version: 3 }));
  vi.stubGlobal("fetch", api);
  render(<Workspace topics={[]} today="2030-01-03" />);
  fireEvent.click(await screen.findByRole("button", { name: /Infrastructure/ }));
  fireEvent.click(screen.getByLabelText(/Finished day 1/));
  fireEvent.click(screen.getByText("Skip past and booked days"));
  expect(screen.getByLabelText("Skip day 1")).toBeDisabled();
  expect(screen.getByLabelText("Skip day 1")).not.toBeChecked();
  expect(screen.getByLabelText("Skip day 2")).toBeChecked();
  expect(screen.getByLabelText("Interview date")).toBeDisabled();
  fireEvent.click(screen.getByText("Add topic"));
  fireEvent.change(screen.getAllByLabelText("Topic")[1], { target: { value: "Replication" } });
  fireEvent.change(screen.getAllByLabelText("Priority")[1], { target: { value: "LOW" } });
  fireEvent.change(screen.getAllByLabelText("Minutes per session")[1], { target: { value: "20" } });
  fireEvent.click(screen.getByText("Save revision"));
  await screen.findByText("Saved revision 3.");
  const payload = JSON.parse(api.mock.calls[1][1].body);
  expect(payload).toMatchObject({ expectedVersion: 2, completed: [session], skippedDayIndices: [2] });
  expect(payload.gaps[1]).toEqual({ topic: "Replication", severity: "LOW", estimatedMinutes: 20 });
  fireEvent.click(screen.getByLabelText(/Finished day 1/));
  expect(screen.getByLabelText("Interview date")).toBeEnabled();
});

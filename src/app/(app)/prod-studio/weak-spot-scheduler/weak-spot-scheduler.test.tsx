import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Workspace from "./workspace";

afterEach(() => { vi.unstubAllGlobals(); });

it("a practice topic can be added and removed before scheduling", async () => {
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null }));
  vi.stubGlobal("fetch", api);
  render(<Workspace />);
  await screen.findByText("No saved entries yet.");
  fireEvent.click(screen.getByText("Add topic"));
  const topics = screen.getAllByLabelText("Topic");
  expect(topics).toHaveLength(2);
  fireEvent.change(topics[1], { target: { value: "Consensus" } });
  fireEvent.click(screen.getAllByText("Remove topic")[0]);
  expect(screen.getByLabelText("Topic")).toHaveValue("Consensus");
  fireEvent.change(screen.getByLabelText("Attempt score (%)"), { target: { value: "69" } });
  expect(screen.getByLabelText("Attempt score (%)")).toHaveValue(69);
  expect(api).toHaveBeenCalledTimes(1);
});

it("restores a reminder, keeps calendar fields on a single line and carries the previous score forward", async () => {
  const date = "2035-05-05T14:00:00.000Z";
  const drill = { conceptId: "review", title: "Caches, eviction; TTL\nPolicy", estimatedMinutes: 3,
    scorePct: 42, reviewedAt: date, repetitions: 0, previousIntervalDays: 0, previousEasiness: 2.5 };
  const due = { ...drill, autoRequeued: true, nextReviewAt: "2035-05-06T14:00:00.000Z", easinessFactor: 2, intervalDays: 1 };
  const row = { id: "plan", updatedAt: date, status: "SCHEDULED", version: 3, degradedFallbackUsed: false,
    input: { interviewDateIso: "2035-05-10T14:00:00.000Z", drills: [drill], timeZone: "UTC" },
    result: { autoRequeuedCount: 1, dailyMicroDrillQueue: { drills: [due], totalMinutes: 3 },
      scheduledDrills: [due], scheduleSnapshotSha256: "practice" } };
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [row], next: null }))
    .mockResolvedValueOnce(Response.json({}, { status: 409 }));
  vi.stubGlobal("fetch", api);
  render(<Workspace />);
  fireEvent.click(await screen.findByRole("button", { name: /Caches/ }));
  expect(screen.getByText("In your next practice set")).toBeVisible();
  const content = decodeURIComponent(screen.getByText("Download review reminders").getAttribute("href")!);
  expect(content).toContain("SUMMARY:Caches\\, eviction\\; TTL Policy\r\n");
  expect(content).toContain("DTSTART:20350506T140000Z");
  fireEvent.change(screen.getByLabelText("Attempt score (%)"), { target: { value: "86" } });
  fireEvent.change(screen.getByLabelText("Minutes"), { target: { value: "6" } });
  fireEvent.change(screen.getByLabelText("Defer until (optional)"), { target: { value: "2035-05-08T09:00" } });
  fireEvent.click(screen.getByText("Save revision"));
  expect(await screen.findByRole("alert")).toHaveTextContent(/stale/);
  const sent = JSON.parse(api.mock.calls[1][1].body);
  expect(sent.expectedVersion).toBe(3);
  expect(sent.drills[0]).toMatchObject({ scorePct: 86, previousIntervalDays: 1, previousEasiness: 2,
    estimatedMinutes: 6, attempts: [{ at: date, scorePct: 42 }] });
  expect(sent.drills[0].snoozeUntil).toBe(new Date("2035-05-08T09:00").toISOString());
});

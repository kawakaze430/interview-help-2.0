import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Workspace from "./page";

afterEach(() => { vi.unstubAllGlobals(); });

it("clarifications change as a different practice brief is chosen", async () => {
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null }));
  vi.stubGlobal("fetch", api);
  render(<Workspace />);
  await screen.findByText("No saved entries yet.");
  const question = screen.getByLabelText(/Clarifying questions/);
  fireEvent.change(question, { target: { value: "How much budget?" } });
  expect(question).toHaveValue("How much budget?");
  const select = screen.getByLabelText("Practice brief") as HTMLSelectElement;
  fireEvent.change(select, { target: { value: select.options[1].value } });
  expect(question).toHaveValue("");
  fireEvent.change(screen.getByLabelText("Seniority"), { target: { value: "VP" } });
  expect(screen.getByLabelText("Seniority")).toHaveValue("VP");
  expect(api).toHaveBeenCalledTimes(1);
});

it("opens a scored revision and saves a response only once per probe", async () => {
  const probe = "How would you fund this?";
  const row = { id: "decision", status: "SCORED", version: 2, updatedAt: "2030-04-20", degradedFallbackUsed: false,
    input: { levelBand: "DIRECTOR", promptText: "Retention has fallen for two quarters. Decide where to invest the next six months.",
      clarifyingQuestions: ["What is the target?"], proposedStrategy: "Protect the renewal rate." },
    result: { overallScorePct: 60, rubricVersion: "v1", scopingScorePct: 70, tradeoffScorePct: 45, alignmentScorePct: 65,
      evidence: { scope: ["Measured the target"], alternatives: [], alignment: ["Agreed with sales"] }, followUpProbes: [probe] } };
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [row], next: null }))
    .mockResolvedValueOnce(Response.json({}, { status: 409 }));
  vi.stubGlobal("fetch", api);
  render(<Workspace />);
  fireEvent.click(await screen.findByRole("button", { name: /DIRECTOR/ }));
  expect(screen.getByText("Measured the target")).toBeVisible();
  expect(screen.getByText("No explicit evidence found.")).toBeVisible();
  const add = screen.getByText(/Answer probe/);
  fireEvent.click(add);
  expect(add).toBeDisabled();
  const answer = "Move a team from a pilot after leadership review.";
  fireEvent.change(screen.getByLabelText(probe), { target: { value: answer } });
  fireEvent.click(screen.getByText("Save revision"));
  await screen.findByRole("alert");
  expect(JSON.parse(api.mock.calls[1][1].body).turns).toEqual([{ probe, answer }]);
});

import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Workspace from "./page";

afterEach(() => { vi.unstubAllGlobals(); });

it("enforces five companies and supports editing and removing questions", async () => {
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null }));
  vi.stubGlobal("fetch", api);
  render(<Workspace />);
  await screen.findByText("No saved entries yet.");
  fireEvent.click(screen.getByText("Add question"));
  expect(screen.getAllByLabelText("Question")).toHaveLength(2);
  fireEvent.click(screen.getAllByText("Remove answer")[1]);
  const add = screen.getByText("Add company");
  for (let i = 0; i < 4; i++) fireEvent.click(add);
  expect(add).toBeDisabled();
  expect(screen.getAllByLabelText("Company name")).toHaveLength(5);
  fireEvent.click(screen.getAllByText("Remove company")[3]);
  expect(add).toBeEnabled();
  expect(api).toHaveBeenCalledTimes(1);
});

it("matches notes to the ranked firm and keeps the previous score visible until a revision saves", async () => {
  const firms = ["West", "East"].map((companyName, i) => ({ companyName,
    interviewerResponses: [{ interviewedOn: "2030-04-20", question: "How are priorities set?",
      answer: i ? "Agreed every quarter" : "Unclear on review", signal: i ? "GREEN" : "RED" }] }));
  const rankedCompanies = [{ companyName: "East", cultureScorePct: 100 }, { companyName: "West", cultureScorePct: 0 }];
  const row = { id: "review", status: "RANKED", version: 1, updatedAt: "2030-04-20", degradedFallbackUsed: false,
    input: { companies: firms, consentRecordedAt: "2030-04-20T14:00:00.000Z" }, result: { rankedCompanies } };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ items: [row], next: null })));
  render(<Workspace />);
  fireEvent.click(await screen.findByRole("button", { name: /West · East/ }));
  expect(screen.getByRole("table")).toHaveAccessibleName("Side-by-side scorecard");
  expect(screen.getAllByRole("columnheader")[1]).toHaveTextContent("East");
  const notes = screen.getByText("Notes").closest("tr")!;
  expect(notes.querySelector("td")).toHaveTextContent("Agreed every quarter");
  fireEvent.change(screen.getAllByLabelText("Rating")[0], { target: { value: "YELLOW" } });
  fireEvent.change(screen.getAllByLabelText("Answer")[0], { target: { value: "Every other quarter" } });
  expect(screen.getByText("0%")).toBeVisible();
  expect(screen.getByText("Unsaved changes")).toBeVisible();
  const permission = screen.getByRole("checkbox");
  expect(permission).toBeChecked();
  fireEvent.click(permission);
  expect(permission).toBeInvalid();
});

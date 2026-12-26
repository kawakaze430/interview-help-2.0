import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Workspace from "./workspace";

afterEach(() => { vi.unstubAllGlobals(); });

it("an imported offer carries its actual decision date into one process only", async () => {
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null }));
  vi.stubGlobal("fetch", api);
  render(<Workspace applications={[{ id: "a1", company: "Orchard", role: "Director", stage: "OFFER", decision: "2028-03-04", deadline: "2028-03-10" }]}/>);
  await screen.findByText("No saved entries yet.");
  fireEvent.click(screen.getAllByText("Orchard · Director")[0]);
  expect(screen.getAllByLabelText("Employer")[0]).toHaveValue("Orchard");
  expect(screen.getAllByLabelText("Offer expiry")[0]).toHaveValue("2028-03-10");
  expect(screen.getAllByLabelText("Offer expiry")[1]).toHaveValue("");
  fireEvent.click(screen.getByText("Add process"));
  expect(screen.getAllByLabelText("Stage")).toHaveLength(3);
  expect(api).toHaveBeenCalledTimes(1);
});

it("shows a same-day collision and clears the chosen action when the deadline changes", async () => {
  const date = "2031-03-05T00:00:00.000Z";
  const row = { id: "pipeline", status: "REVIEWED", version: 1, updatedAt: date, degradedFallbackUsed: false,
    input: { targetAlignmentWeekIso: date, loops: [
      { company: "North", stage: "OFFER", sourceId: "gone", decision: "REQUEST_EXTENSION",
        offerDeadlineDateIso: date, expectedDecisionDateIso: "2031-03-01T00:00:00.000Z" },
      { company: "West", stage: "FINAL", expectedDecisionDateIso: date },
    ] },
    result: { collisionCount: 1, collisions: [{ earlierCompany: "North", laterCompany: "West", gapDays: 0, severity: "HIGH" }],
      recommendations: [{ company: "North", rationale: "Request more time" }] } };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ items: [row], next: null })));
  render(<Workspace applications={[]} />);
  fireEvent.click(await screen.findByRole("button", { name: /North · West/ }));
  expect(screen.getByRole("alert")).toHaveTextContent(/linked application changed/);
  expect(screen.getByText(/expires on the decision date for West/)).toBeVisible();
  expect(screen.getByText("Request more time")).toBeVisible();
  const choice = screen.getAllByLabelText("My decision")[0];
  expect(choice).toHaveValue("REQUEST_EXTENSION");
  fireEvent.change(screen.getAllByLabelText("Offer expiry")[0], { target: { value: "2031-03-08" } });
  expect(choice).toHaveValue("UNDECIDED");
  fireEvent.change(screen.getAllByLabelText("Employer")[0], { target: { value: "South" } });
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
});

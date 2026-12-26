import { fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import Workspace from "./workspace";

afterEach(() => { vi.unstubAllGlobals(); });

it("selecting a new source clears stale amounts without assuming its currency", async () => {
  const api = vi.fn().mockResolvedValueOnce(Response.json({ items: [], next: null }));
  vi.stubGlobal("fetch", api);
  render(<Workspace offers={[{ revision: "r1", company: "Orchard", role: "Developer", salary: "EUR 90,000" }]}/>);
  await screen.findByText("No saved entries yet.");
  fireEvent.change(screen.getByLabelText("Base salary"), { target: { value: "60000" } });
  fireEvent.click(screen.getByText(/Orchard · Developer/));
  expect(screen.getByLabelText("Company")).toHaveValue("Orchard");
  expect(screen.getByLabelText("Base salary")).toHaveValue(null);
  expect(screen.getByText("Linked to the current offer.")).toBeVisible();
  expect(api).toHaveBeenCalledTimes(1);
});

it("opens an outdated offer and lets the candidate replace the suggested counter with their own", async () => {
  const row = { id: "offer", status: "OPEN", version: 2, updatedAt: "2030-04-20", degradedFallbackUsed: false,
    input: { companyName: "Orchard", roleTitle: "Engineering", offerRevision: "rev1", baseOfferUsd: 90000,
      targetTotalCompUsd: 105000, floorUsd: 95000, explodingDeadlineHours: 36 },
    result: { yearOneTotalCompUsd: 90000, steadyStateTotalCompUsd: 90000, belowFloor: true,
      recommendedCounter: { totalCompYearOneUsd: 105000, baseUsd: 95000, equityAnnualUsd: 5000, signOnUsd: 5000 },
      unanswered: ["BASE"], leverageState: "ANCHOR", scenarios: [{ scenarioId: "BASE", label: "Fixed base",
        recruiterObjection: "The base is fixed.", candidateCounterScript: "Can we revisit equity?" }] } };
  vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(Response.json({ items: [row], next: null })));
  render(<Workspace offers={[]} />);
  fireEvent.click(await screen.findByRole("button", { name: /Orchard/ }));
  expect(screen.getByText(/original offer changed/)).toBeVisible();
  expect(screen.getByRole("alert")).toHaveTextContent(/Below your minimum/);
  fireEvent.click(screen.getByText("Fixed base"));
  fireEvent.click(screen.getByText("Use as draft"));
  expect(screen.getByLabelText("Counterproposal")).toHaveValue("Can we revisit equity?");
  fireEvent.change(screen.getByLabelText("Reply to Fixed base"), { target: { value: "Could we increase the bonus?" } });
  fireEvent.click(screen.getByText("Use as draft"));
  expect(screen.getByLabelText("Counterproposal")).toHaveValue("Could we increase the bonus?");
  expect(screen.getByText(/Fixed base · practiced/)).toBeVisible();
});

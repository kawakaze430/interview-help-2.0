import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";

import type { ActionResult } from "@/lib/action";
import type { AtsAnalysis } from "@/lib/ats-score";

import type { AtsKeywordFix } from "./ats-actions";
import { AtsPanel } from "./ats-panel";

const analysis: AtsAnalysis = {
  score: 64,
  factors: [
    { key: "keywords", label: "Keyword coverage", score: 33, detail: "1 of 3 keywords appears in the resume." },
    { key: "role", label: "Role alignment", score: null, detail: "No job title was saved." },
    { key: "impact", label: "Quantified impact", score: 50, detail: "1 of 2 bullets shows a result with a number." },
    { key: "format", label: "Formatting", score: 100, detail: "The resume uses a single column." },
  ],
  keywords: [
    { keyword: "TypeScript", requirement: "TypeScript experience", status: "present", evidence: null, fixable: false },
    { keyword: "SQL", requirement: "SQL for reporting", status: "supported", evidence: "Built a weekly report using SQL.", fixable: true },
    { keyword: "AWS", requirement: "AWS experience", status: "gap", evidence: null, fixable: false },
  ],
};

const fix: AtsKeywordFix = {
  keyword: "SQL",
  unitId: "experience:eng",
  unitLabel: "Software engineer",
  evidence: "Built a weekly report using SQL.",
  before: "Maintained the internal dashboard.",
  after: "Maintained the internal dashboard.\nBuilt a weekly report using SQL.",
  revision: "test-revision",
};

function setup(getAnalysis = vi.fn(() => analysis), canFix = true) {
  const onPreview = vi.fn<(keyword: string, requirement: string) => Promise<ActionResult<AtsKeywordFix>>>()
    .mockResolvedValue({ ok: true, data: fix });
  const onApply = vi.fn(async () => true);
  render(<AtsPanel getAnalysis={getAnalysis} canFix={canFix} onPreview={onPreview} onApply={onApply} />);
  return { getAnalysis, onPreview, onApply, user: userEvent.setup() };
}

async function open(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByRole("button", { name: "ATS score" }));
  return screen.findByRole("dialog", { name: "ATS compatibility" });
}

describe("ATS report and safe keyword fixes", () => {
  it("computes the report on open and distinguishes visible, supported, and unsupported keywords", async () => {
    const { getAnalysis, user } = setup();
    expect(getAnalysis).not.toHaveBeenCalled();
    const dialog = await open(user);

    expect(dialog).toHaveTextContent("64/100");
    expect(dialog).toHaveTextContent("Role alignment");
    expect(dialog).toHaveTextContent("Unavailable");
    expect(dialog).toHaveTextContent("No job title was saved.");
    expect(dialog).toHaveTextContent("In the resume");
    expect(dialog).toHaveTextContent("Supported by the profile");
    expect(dialog).toHaveTextContent("Needs supporting evidence");
    expect(within(dialog).getAllByRole("button", { name: /review fix/i })).toHaveLength(1);
    expect(within(dialog).getByRole("heading", { name: "ATS compatibility" })).toHaveFocus();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("button", { name: "ATS score" })).toHaveFocus();
  });

  it("shows the candidate evidence and before and after text, then applies only on explicit confirmation", async () => {
    const { onPreview, onApply, user } = setup();
    const dialog = await open(user);
    await user.click(within(dialog).getByRole("button", { name: "Review fix for SQL" }));

    expect(onPreview).toHaveBeenCalledWith("SQL", "SQL for reporting");
    expect(onApply).not.toHaveBeenCalled();
    expect(within(dialog).getByRole("heading", { name: "Review fix for SQL" })).toHaveFocus();
    expect(dialog).toHaveTextContent("Software engineer");
    expect(dialog).toHaveTextContent("Profile evidence");
    expect(dialog).toHaveTextContent(fix.evidence);
    expect(dialog).toHaveTextContent("Current text");
    expect(dialog).toHaveTextContent(fix.before);
    expect(dialog).toHaveTextContent("Suggested text");

    await user.click(within(dialog).getByRole("button", { name: "Cancel preview" }));
    expect(onApply).not.toHaveBeenCalled();
    await user.click(within(dialog).getByRole("button", { name: "Review fix for SQL" }));
    await user.click(within(dialog).getByRole("button", { name: "Apply to resume" }));
    expect(onApply).toHaveBeenCalledWith(fix);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });

  it("requires a fresh preview after an unsuccessful apply", async () => {
    const { onApply, user } = setup();
    onApply.mockResolvedValueOnce(false);
    const dialog = await open(user);
    await user.click(within(dialog).getByRole("button", { name: "Review fix for SQL" }));
    await user.click(within(dialog).getByRole("button", { name: "Apply to resume" }));

    expect(within(dialog).getByRole("alert")).toHaveTextContent("Review a fresh suggestion");
    expect(within(dialog).queryByRole("button", { name: "Apply to resume" })).not.toBeInTheDocument();
    expect(within(dialog).getByRole("button", { name: "Review fix for SQL" })).toBeEnabled();
  });

  it("announces a pending request and shows the eligibility error without entering review", async () => {
    const { onPreview, user } = setup();
    const preview = Promise.withResolvers<ActionResult<AtsKeywordFix>>();
    onPreview.mockReturnValueOnce(preview.promise);
    const dialog = await open(user);
    const button = within(dialog).getByRole("button", { name: "Review fix for SQL" });
    await user.click(button);
    expect(within(dialog).getByRole("status")).toHaveTextContent("Preparing a preview");
    expect(button).toBeDisabled();
    preview.resolve({ ok: false, error: "The profile evidence changed." });

    expect(await within(dialog).findByRole("alert")).toHaveTextContent("The profile evidence changed.");
    expect(within(dialog).queryByRole("button", { name: "Apply to resume" })).not.toBeInTheDocument();
    expect(button).toBeEnabled();
  });

  it("reports insufficient inputs and leaves fixes unavailable while editing the draft", async () => {
    const { onPreview, user } = setup(vi.fn(() => ({ ...analysis, score: null })), false);
    const dialog = await open(user);
    expect(dialog).toHaveTextContent("There isn’t enough information for an overall score.");
    expect(dialog).toHaveTextContent("Safe fixes are available after you finish editing the resume.");
    const button = within(dialog).getByRole("button", { name: "Review fix for SQL" });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(onPreview).not.toHaveBeenCalled();
  });
});

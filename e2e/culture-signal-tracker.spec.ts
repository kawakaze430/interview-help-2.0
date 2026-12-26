import { expect, test } from "@playwright/test";

test("compare interview evidence from five employers and revise the signal", async ({ page }) => {
  await page.goto("/prod-studio");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const link = page.locator('a[href="/prod-studio/culture-signal-tracker"]');
  await expect(setup.or(link)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  await link.click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeEnabled();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const firms = ["North", "South", "East", "West", "Central"];
  const group = (number: number) => page.getByRole("group", { name: "Company " + number, exact: true });
  for (const [i, name] of firms.entries()) {
    if (i) await button("Add company").click();
    const company = group(i + 1);
    await company.getByLabel("Company name").fill(name);
    await company.getByLabel("Interview date").fill("2026-12-20");
    await company.getByRole("textbox", { name: "Answer", exact: true }).fill(name + " shared a specific example.");
    await company.getByLabel("Rating").selectOption(i === 4 ? "RED" : "GREEN");
  }
  await expect(button("Add company")).toBeDisabled();
  await page.getByLabel(/permission to save/).check();
  await button("Build scorecard").click();
  await expect(page.getByRole("cell", { name: "0%", exact: true })).toBeVisible();
  const scorecard = page.getByRole("table", { name: "Side-by-side scorecard" });
  for (const name of firms) {
    await expect(scorecard.getByRole("columnheader", { name, exact: true })).toBeVisible();
    await expect(scorecard.getByText(name + " shared a specific example.", { exact: true })).toHaveCount(1);
  }
  await group(5).getByLabel("Rating").selectOption("YELLOW");
  await button("Save revision").click();
  await expect(page.getByRole("cell", { name: "50%", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Saved results" })).toBeVisible();
  page.once("dialog", d => d.accept());
  await button("Archive").click();
  await expect(page.getByText("Archived.", { exact: true })).toBeVisible();
});

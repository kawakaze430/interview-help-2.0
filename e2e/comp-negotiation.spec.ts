import { expect, test } from "@playwright/test";

test("practice five recruiter objections and revise a counterproposal", async ({ page }) => {
  await page.goto("/prod-studio");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const link = page.locator('a[href="/prod-studio/comp-negotiation"]');
  await expect(setup.or(link)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  await link.click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeEnabled();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByLabel("Company", { exact: true }).fill("Sample Co");
  await page.getByLabel("Role", { exact: true }).fill("Designer");
  await page.getByLabel("Base salary").fill("80000");
  await page.getByLabel("First-year target").fill("91000");
  await page.getByLabel("Walk-away minimum").fill("90000");
  await button("Start rehearsal").click();
  await expect(page.getByText(/5 objections left/)).toBeVisible();
  await page.getByText("Base Salary Band Cap", { exact: true }).click();
  await page.getByLabel("Reply to Base Salary Band Cap").fill("Can we discuss a sign-on bonus?");
  await page.getByRole("button", { name: "Use as draft" }).click();
  await button("Save revision").click();
  await expect(page.getByText(/4 objections left/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Saved results" })).toBeVisible();
  page.once("dialog", d => d.accept());
  await button("Archive").click();
  await expect(page.getByText("Archived.", { exact: true })).toBeVisible();
});

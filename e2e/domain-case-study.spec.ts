import { expect, test } from "@playwright/test";

test("choose a case, inspect its exhibit and submit a timed answer", async ({ page }) => {
  await page.goto("/prod-studio");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const link = page.locator('a[href="/prod-studio/domain-case-study"]');
  await expect(setup.or(link)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  await link.click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeEnabled();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByLabel("Case pack").selectOption("MBB_CONSULTING");
  await expect(page.getByLabel("Case study").locator("option")).toHaveCount(15);
  await page.getByLabel("Case pack").selectOption("PM_PRODUCT_SENSE");
  await page.getByText("Funnel Conversion", { exact: true }).click();
  await expect(page.getByText("61.2%")).toBeVisible();
  await button("Start timer").click();
  await page.getByLabel("Your recommendation").fill("Compare the funnel by cohort and run a retention experiment.");
  await button("Grade attempt").click();
  await expect(page.getByText(/Covered · funnel/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Saved results" })).toBeVisible();
  page.once("dialog", d => d.accept());
  await button("Archive").click();
  await expect(page.getByText("Archived.", { exact: true })).toBeVisible();
});

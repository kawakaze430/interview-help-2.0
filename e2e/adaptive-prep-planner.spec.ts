import { expect, test } from "@playwright/test";

test("completed calendar sessions survive a skipped day and a topic change", async ({ page }) => {
  await page.goto("/prod-studio");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const link = page.locator('a[href="/prod-studio/adaptive-prep-planner"]');
  await expect(setup.or(link)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  await link.click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeEnabled();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByLabel("Target role").fill("Engineering manager");
  await page.getByLabel("Interview date").fill("2035-05-07");
  await page.getByLabel("Topic", { exact: true }).fill("Coaching");
  await button("Build calendar").click();
  await page.getByLabel(/Finished day 1 ·/).check();
  await page.getByLabel("Skip day 2", { exact: true }).check();
  await page.getByLabel("Topic", { exact: true }).fill("Prioritization");
  await button("Save revision").click();
  await expect(page.getByText("6 practice days · 1 skipped")).toBeVisible();
  await expect(page.getByLabel("Finished day 1 · Coaching")).toBeChecked();
  await expect(page.getByRole("region", { name: "Saved results" })).toBeVisible();
  page.once("dialog", d => d.accept());
  await button("Archive").click();
  await expect(page.getByText("Archived.", { exact: true })).toBeVisible();
});

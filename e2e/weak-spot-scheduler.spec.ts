import { expect, test } from "@playwright/test";

test("a low mark restarts the interval and the next attempt retains its history", async ({ page }) => {
  await page.goto("/prod-studio");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const link = page.locator('a[href="/prod-studio/weak-spot-scheduler"]');
  await expect(setup.or(link)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  await link.click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeEnabled();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByLabel("Interview time").fill("2035-05-07T14:00");
  await page.getByLabel("Topic", { exact: true }).fill("Queue ownership");
  await page.getByLabel("Attempt score (%)").fill("55");
  await button("Schedule reviews").click();
  await expect(page.getByText(/1 requeued/)).toBeVisible();
  await expect(page.getByText("Download review reminders")).toHaveAttribute("href", /^data:text\/calendar/);
  await page.getByLabel("Attempt score (%)").fill("85");
  await button("Save revision").click();
  await expect(page.getByText(/0 requeued/)).toBeVisible();
  await expect(page.getByText(/Previous scores · 55%/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Saved results" })).toBeVisible();
  page.once("dialog", d => d.accept());
  await button("Archive").click();
  await expect(page.getByText("Archived.", { exact: true })).toBeVisible();
});

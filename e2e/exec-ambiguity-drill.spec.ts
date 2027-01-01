import { expect, test } from "@playwright/test";

test("a director answers an evidence-based follow-up and sees a second score", async ({ page }) => {
  await page.goto("/prod-studio");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const link = page.locator('a[href="/prod-studio/exec-ambiguity-drill"]');
  await expect(setup.or(link)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  await link.click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeEnabled();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByLabel("Clarifying questions, one per line").fill("What is the retention goal?");
  await page.getByLabel("Decision and alternatives").fill("Start with a small pilot and report results.");
  await button("Score strategy").click();
  await expect(page.getByText(/overall · exec-1/)).toBeVisible();
  await page.getByRole("button", { name: /Answer probe/ }).first().click();
  await page.locator("textarea").last().fill("The goal is retention. I will align with finance and reduce cost and risk.");
  await button("Save revision").click();
  await expect(page.getByText("Saved revision 2.")).toBeVisible();
  await expect(page.getByRole("region", { name: "Saved results" })).toBeVisible();
  await expect(page.getByText(/1 of 6 follow-ups answered/)).toBeVisible();
  await expect(page.getByRole("button", { name: /If funding falls by 20%/ })).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: /DIRECTOR · Retention/ }).click();
  await expect(page.getByText(/1 of 6 follow-ups answered/)).toBeVisible();
  page.once("dialog", d => d.accept());
  await button("Archive").click();
  await expect(page.getByText("Archived.", { exact: true })).toBeVisible();
});

import { expect, test } from "@playwright/test";

test("compare interview evidence from two employers and revise the signal", async ({ page }) => {
  await page.goto("/prod-studio");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const link = page.locator('a[href="/prod-studio/culture-signal-tracker"]');
  await expect(setup.or(link)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  await link.click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeEnabled();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  for (const [i, name] of ["North", "South"].entries()) {
    if (i) await button("Add company").click();
    await page.getByLabel("Company name").nth(i).fill(name);
    await page.getByLabel("Interview date").nth(i).fill("2026-12-20");
    await page.getByLabel("Answer", { exact: true }).nth(i).fill("Shared a specific example.");
    await page.getByLabel("Rating").nth(i).selectOption(i ? "RED" : "GREEN");
  }
  await page.getByLabel(/permission to save/).check();
  await button("Build scorecard").click();
  await expect(page.getByRole("cell", { name: "0%", exact: true })).toBeVisible();
  await page.getByLabel("Rating").last().selectOption("YELLOW");
  await button("Save revision").click();
  await expect(page.getByRole("cell", { name: "50%", exact: true })).toBeVisible();
  await expect(page.getByRole("region", { name: "Saved results" })).toBeVisible();
  page.once("dialog", d => d.accept());
  await button("Archive").click();
  await expect(page.getByText("Archived.", { exact: true })).toBeVisible();
});

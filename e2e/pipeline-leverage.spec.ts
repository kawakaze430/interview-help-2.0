import { expect, test } from "@playwright/test";

test("a deadline extension clears a collision between two active processes", async ({ page }) => {
  await page.goto("/prod-studio");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const link = page.locator('a[href="/prod-studio/pipeline-leverage"]');
  await expect(setup.or(link)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  await link.click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeEnabled();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.getByLabel("Target week").fill("2035-03-04");
  for (const [i, name] of ["Acme", "Booth"].entries()) {
    await page.getByLabel("Employer", { exact: true }).nth(i).fill(name);
    await page.getByLabel("Expected decision", { exact: true }).nth(i).fill(i ? "2035-03-11" : "2035-03-02");
  }
  await page.getByLabel("Offer expiry").first().fill("2035-03-06");
  await button("Check deadlines").click();
  await expect(page.getByText(/1 deadline conflicts/)).toBeVisible();
  await page.getByLabel("Offer expiry").first().fill("2035-03-12");
  await button("Save revision").click();
  await expect(page.getByText(/0 deadline conflicts/)).toBeVisible();
  await expect(page.getByRole("region", { name: "Saved results" })).toBeVisible();
  page.once("dialog", d => d.accept());
  await button("Archive").click();
  await expect(page.getByText("Archived.", { exact: true })).toBeVisible();
});

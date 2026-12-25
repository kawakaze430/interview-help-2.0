import { expect, test } from "@playwright/test";

test("an owner can provision a workspace and rotate a member key", async ({ page }) => {
  await page.goto("/prod-studio");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const keys = page.getByText(/Member API keys/);
  await expect(setup.or(keys)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  await keys.click();
  const label = "Studio " + Date.now();
  await page.getByLabel("New key name").fill(label);
  await page.getByRole("button", { name: "Issue key" }).click();
  const secret = page.locator("section[aria-label='Studio workspace'] code");
  await expect(secret).toHaveText(/^ih2_live_/);
  await page.getByRole("button", { name: "Hide secret" }).click();
  await expect(secret).toHaveCount(0);
  const field = page.getByLabel("Name for " + label);
  await field.fill(label + " rotated");
  await field.locator("..").getByRole("button", { name: "Rename" }).click();
  await expect(page.getByLabel("Name for " + label + " rotated")).toBeVisible();
  await page.reload();
  await keys.click();
  await expect(secret).toHaveCount(0);
  page.once("dialog", dialog => dialog.accept());
  await page.getByLabel("Name for " + label + " rotated").locator("..").getByRole("button", { name: "Revoke" }).click();
  await expect(field).toHaveCount(0);
});

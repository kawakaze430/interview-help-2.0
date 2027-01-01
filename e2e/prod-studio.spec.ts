import { expect, test } from "@playwright/test";

test("an owner can provision a workspace, issue, rename and revoke a member key", async ({ page }) => {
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

test("workspace recovers from a lost request and rejects tenant overrides", async ({ page }) => {
  await page.route("**/api/studio/keys", route => route.abort(), { times: 1 });
  await page.goto("/prod-studio");
  const panel = page.getByRole("region", { name: "Studio workspace" });
  await expect(panel.getByRole("alert")).toBeVisible();
  await panel.getByRole("button", { name: "Refresh keys" }).click();
  await expect(panel.getByText(/Member API keys/).or(panel.getByRole("button", { name: "Create workspace" }))).toBeVisible();
  await expect(panel.getByRole("alert")).toHaveCount(0);
  const denied = await page.request.get("/api/studio/keys", { headers: { "x-tenant-id": "another-workspace" } });
  expect(denied.status()).toBe(403);
  expect(denied.headers()["cache-control"]).toContain("no-store");
});

test("Studio opens an installed exercise without invoking uninstalled sample endpoints", async ({ page }) => {
  const calls: string[] = [];
  page.on("request", req => { if (req.url().includes("/api/v2/prod/")) calls.push(req.url()); });
  await page.goto("/prod-studio");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const filter = page.getByRole("searchbox", { name: "Find a practice tool" });
  await expect(setup.or(filter)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  await filter.fill("F45");
  const feature = page.getByRole("navigation", { name: "Studio features" }).getByRole("link");
  await expect(feature).toHaveCount(1);
  expect(calls).toEqual([]);
  await feature.click();
  await expect(page.getByRole("button", { name: "New entry" })).toBeEnabled();
});

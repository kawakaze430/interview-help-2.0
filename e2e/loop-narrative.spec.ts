import { expect, test } from "@playwright/test";

test("an owner sees a repeated story across rounds, revises the loop and archives it", async ({ page }) => {
  await page.goto("/prod-studio");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const link = page.locator('a[href="/prod-studio/loop-narrative"]');
  await expect(setup.or(link)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  await link.click();
  const name = "loop-" + Date.now();
  await page.getByLabel("Loop ID").fill(name);
  for (const [i, person] of ["Ana", "Ravi"].entries()) {
    if (i) await page.getByRole("button", { name: "Add round" }).click();
    await page.getByLabel("Interviewer", { exact: true }).nth(i).fill(person);
    await page.getByLabel("Story ID", { exact: true }).nth(i).fill("migration");
    await page.getByLabel("Story summary").nth(i).fill("I led the database migration.");
  }
  await expect(page.getByText(/Already used/)).toBeVisible();
  await page.getByLabel(/Reason for intentional reuse/).fill("Panel requested the same project.");
  const request = page.waitForResponse(r => r.request().method() === "POST" && r.url().endsWith("/prod/loop-narrative"));
  await page.getByRole("button", { name: "Compare rounds" }).click();
  expect((await request).status()).toBe(201);
  await expect(page.getByText("1 cross-round warnings")).toBeVisible();
  await page.reload();
  await page.getByRole("button", { name: new RegExp(name) }).click();
  await page.getByLabel("Story ID", { exact: true }).last().fill("mentoring");
  await page.getByLabel("Story summary").last().fill("Mentored two new designers.");
  await page.getByLabel(/Reason for intentional reuse/).fill("");
  await page.getByRole("button", { name: "Save revision" }).click();
  await expect(page.getByText("0 cross-round warnings")).toBeVisible();
  await page.getByText("Earlier reviews").click();
  await expect(page.getByText(/Revision 1 · 1 warnings/)).toContainText("Panel requested the same project.");
  page.once("dialog", d => d.accept());
  await page.getByRole("button", { name: "Archive", exact: true }).click();
  await expect(page.getByText("Archived.", { exact: true })).toBeVisible();
});

test("same loop ID carries interview evidence into a separate saved entry", async ({ page }) => {
  await page.goto("/prod-studio/loop-narrative");
  const key = "campaign-" + crypto.randomUUID();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await expect(button("New entry")).toBeEnabled();
  for (const [index, interviewer] of ["Asha", "Lee"].entries()) {
    if (index) await button("New entry").click();
    await page.getByLabel("Loop ID", { exact: true }).fill(key);
    await page.getByLabel("Round", { exact: true }).selectOption(String(index + 1));
    await page.getByLabel("Interviewer", { exact: true }).fill(interviewer);
    await page.getByLabel("Story ID", { exact: true }).fill("rebuild");
    await page.getByLabel("Story summary").fill("I rebuilt the dashboard.");
    await button("Compare rounds").click();
    await expect(page.getByText(index + " cross-round warnings", { exact: true })).toBeVisible();
  }
  await expect(page.getByText(/Asha · rebuild · previous session/)).toBeVisible();
  for (const person of ["Lee", "Asha"]) {
    await page.getByRole("button", { name: key + " · " + person }).click();
    page.once("dialog", d => d.accept());
    await button("Archive").click();
    await expect(page.getByText("Archived.", { exact: true })).toBeVisible();
  }
});

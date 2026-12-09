import { expect, test } from "@playwright/test";

import { answerUsagePing, fakePings, resetData } from "./support";

test.beforeEach(resetData);
test.afterEach(() => answerUsagePing("off"));

test("the standalone server never prompts for telemetry by default", async ({ page }) => {
  const before = (await fakePings()).length;
  await page.goto("/");
  await expect(page.getByRole("heading", { level: 1 })).toBeVisible();
  await expect(page.getByRole("dialog", { name: "Send a daily usage ping?" })).toHaveCount(0);
  expect(await fakePings()).toHaveLength(before);
});

test("a stored opt-in cannot override the standalone telemetry default", async ({ page }) => {
  await answerUsagePing("on");
  const before = (await fakePings()).length;
  await page.goto("/settings?section=about");
  const toggle = page.getByRole("switch", { name: "Send the daily usage ping" });
  await expect(toggle).toBeDisabled();
  await expect(toggle).toHaveAttribute("aria-checked", "false");
  expect(await fakePings()).toHaveLength(before);
});

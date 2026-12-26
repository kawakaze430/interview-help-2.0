import { expect, test } from "@playwright/test";

test.use({ permissions: ["camera", "microphone"], launchOptions: { args: ["--use-fake-device-for-media-stream", "--use-fake-ui-for-media-stream"] } });
test.setTimeout(90000);

test("a single device take remains local while a transcript is scored", async ({ page }) => {
  const studio = await page.goto("/prod-studio");
  expect(studio?.headers()["permissions-policy"]).toContain("camera=(), microphone=()");
  expect(studio?.headers()["content-security-policy"]).not.toContain("media-src");
  const setup = page.getByRole("button", { name: "Create workspace" });
  const link = page.locator('a[href="/prod-studio/async-video-booth"]');
  await expect(setup.or(link)).toBeVisible();
  if (await setup.isVisible()) await setup.click();
  const documentResponse = page.waitForResponse(r => r.request().isNavigationRequest() && r.url().endsWith("/async-video-booth"));
  await link.click();
  const headers = (await documentResponse).headers();
  expect(headers["permissions-policy"]).toContain("camera=(self), microphone=(self)");
  expect(headers["content-security-policy"]).toContain("media-src 'self' blob:");
  await expect(page.getByRole("button", { name: "New entry" })).toBeEnabled();
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const sent: string[] = [];
  page.on("request", request => {
    if (request.method() === "POST" && request.url().endsWith("/async-video-booth")) sent.push(request.postData() || "");
  });
  await page.getByLabel("Interview question", { exact: true }).fill("Tell us about your last launch.");
  await button("Allow devices and start").click();
  await expect(page.getByRole("timer")).toContainText("preparing");
  await expect(button("Finish take")).toBeVisible({ timeout: 40000 });
  await expect(page.getByRole("timer")).toContainText(/recording · 11[0-8]s/);
  await button("Finish take").click();
  await expect(page.getByLabel("Local playback")).toHaveAttribute("src", /^blob:/);
  const playable = await page.getByLabel("Local playback").evaluate(async (node: HTMLVideoElement) => {
    node.muted = true;
    await node.play();
    node.pause();
    return node.readyState;
  });
  expect(playable).toBeGreaterThanOrEqual(2);
  await expect(button("Allow devices and start")).toHaveCount(0);
  expect(sent).toEqual([]);
  await page.getByLabel("Transcript to save").fill("I led a rollout for 40 teams and saved two days.");
  await page.getByLabel(/Save my question/).check();
  await button("Score transcript").click();
  await expect(page.getByText(/words per minute/)).toBeVisible();
  expect(sent).toHaveLength(1);
  expect(sent[0]).not.toMatch(/blob:|base64|video\//);
  await button("Delete local video").click();
  await expect(page.getByLabel("Local playback")).toHaveCount(0);
  await expect(page.getByRole("region", { name: "Saved results" })).toBeVisible();
  page.once("dialog", d => d.accept());
  await button("Archive").click();
  await expect(page.getByText("Archived.", { exact: true })).toBeVisible();
});

test("permission denial recovers without starting the timer", async ({ page }) => {
  await page.addInitScript(() => {
    navigator.mediaDevices.getUserMedia = async () => { throw new DOMException("Blocked", "NotAllowedError"); };
  });
  await page.goto("/prod-studio/async-video-booth");
  await page.getByLabel("Interview question", { exact: true }).fill("Tell us about yourself.");
  const start = page.getByRole("button", { name: "Allow devices and start" });
  await start.click();
  await expect(page.getByText(/Check device permissions/)).toBeVisible();
  await expect(start).toBeEnabled();
  await expect(page.getByRole("timer")).toHaveCount(0);
});

import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { checkWindow } from "./admission";

const scope = { tenantId: "private-workspace", feature: "R06-F01" };
const config = { url: "https://redis.example", token: randomUUID() };

it("selects database admission only when the Redis provider is absent", async () => {
  const send = vi.fn<typeof fetch>();
  expect(await checkWindow(scope, {}, send)).toBe("local-db");
  for (const incomplete of [{ url: config.url }, { token: config.token }, { ...config, url: "http://redis.example" }]) {
    expect(await checkWindow(scope, incomplete, send)).toBe("unavailable");
  }
  expect(send).not.toHaveBeenCalled();
});

it("sends one atomic command with opaque tenant and feature buckets and unique request IDs", async () => {
  const send = vi.fn<typeof fetch>().mockImplementation(async () => Response.json({ result: 1 }));
  for (const input of [scope, scope, { ...scope, tenantId: "other" }, { ...scope, feature: "R06-F02" }]) {
    expect(await checkWindow(input, config, send)).toBe("admitted");
  }
  const commands = send.mock.calls.map(([, init]) => {
    expect(init).toMatchObject({ method: "POST", redirect: "error", cache: "no-store" });
    const body = String(init?.body);
    expect(body).not.toContain(config.token);
    expect(body).not.toContain(scope.tenantId);
    return JSON.parse(body) as string[];
  });
  expect(commands[0].slice(0, 3)).toEqual(["EVAL", expect.stringContaining("ZREMRANGEBYSCORE"), "1"]);
  expect(commands[0][3]).toBe(commands[1][3]);
  expect(new Set(commands.map(c => c[3])).size).toBe(3);
  expect(new Set(commands.map(c => c[4])).size).toBe(4);
});

it("distinguishes denial from a broken or unreachable provider and never permits either", async () => {
  expect(await checkWindow(scope, config, async () => Response.json({ result: 0 }))).toBe("limited");
  for (const response of [new Response(null, { status: 503 }), Response.json({ error: "busy" }), Response.json({ result: "1" }), new Response("bad")]) {
    expect(await checkWindow(scope, config, async () => response)).toBe("unavailable");
  }
  expect(await checkWindow(scope, config, async () => { throw new Error("offline"); })).toBe("unavailable");
});

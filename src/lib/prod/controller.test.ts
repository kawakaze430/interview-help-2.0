import { expect, it } from "vitest";
import { TenantResilienceController } from "./batch01-kernel";

it("isolates direct handler fixture budgets, failures, expiry and resets", () => {
  const c = new TenantResilienceController(2, 100, 40, 1, 2);
  expect(c.consumeRateLimit("a", 0)).toBe(true);
  expect(c.consumeRateLimit("a", 100)).toBe(false);
  expect(c.consumeRateLimit("b", 100)).toBe(true);
  expect(c.consumeRateLimit("a", 500)).toBe(true);
  c.recordFailure("a", 100);
  c.recordFailure("a", 110);
  expect(c.isDegraded("a", 120)).toBe(true);
  expect(c.isDegraded("b", 120)).toBe(false);
  expect(c.isDegraded("a", 151)).toBe(false);
  c.recordSuccess("a");
  c.setDegraded("a", true);
  expect(c.isDegraded("a")).toBe(true);
  c.setDegraded("a", false);
  c.resetTenant("a");
  expect(c.isDegraded("a")).toBe(false);
});

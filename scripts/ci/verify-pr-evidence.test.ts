import { describe, expect, it } from "vitest";

import {
  validateDiff,
  validatePrBody,
  validateTestReport,
} from "./verify-pr-evidence.mjs";

const VALID_PR_BODY = `
## Summary
Implements Batch 1 production persistence, auth, and UI.

Part of #5 (R06-F01, R06-F02, R06-F03, R06-F04, R06-F05)

## Acceptance Evidence
| Feature | Layer 1 DB | Layer 2 Crypto | Layer 3 Auth/Routes | Layer 4 UI/Tests |
| --- | --- | --- | --- | --- |
| R06-F01 | Prisma + SQL | SHA-256/HMAC | prodGuard + Zod | Mounted CRUD + Vitest |

## Before-Fix / Negative-Case Proof
Verified that spoofed x-tenant-id/x-actor-roles headers return 401 UNAUTHENTICATED, stale expectedVersion returns 409 Conflict, and cyclic graphs return 400.

## Exact Commands & Results
- \`yarn lint --max-warnings=0\`: 0 errors, 0 warnings
- \`yarn typecheck\`: 0 errors
- \`npx vitest run --reporter=json\`: 100% passed, 0 skipped

## Checklist
- [x] Normalized Prisma models and SQL migrations added
- [x] Real WebCrypto / Node crypto only (zero FNV-1a / MD5)
- [x] Centralized fail-closed auth guard wired (zero spoofable headers)
- [x] Positive and negative tests passing with JSON report
`;

describe("verify-pr-evidence.mjs", () => {
  describe("validatePrBody", () => {
    it("passes a complete PR body using Part of #5", () => {
      expect(validatePrBody(VALID_PR_BODY)).toEqual([]);
    });

    it("fails closed on auto-close keywords targeting master trackers (#2, #5, #6)", () => {
      const bad = VALID_PR_BODY.replace("Part of #5", "Closes #5");
      const errors = validatePrBody(bad);
      expect(errors.some((e) => e.includes("Closes #5"))).toBe(true);
    });

    it("fails closed on unchecked checklist items", () => {
      const bad = VALID_PR_BODY.replace("- [x] Normalized", "- [ ] Normalized");
      const errors = validatePrBody(bad);
      expect(errors.some((e) => e.includes("unchecked checklist"))).toBe(true);
    });

    it("fails closed when required sections are missing", () => {
      const errors = validatePrBody("## Summary\nMinimal body without sections.");
      expect(errors.length).toBeGreaterThanOrEqual(4);
    });
  });

  describe("validateDiff", () => {
    it("passes a clean diff with real crypto and no test bypasses", () => {
      const cleanDiff = [
        "+++ b/src/lib/example.ts",
        "+import { createHash } from 'node:crypto';",
        "+export const digest = (s: string) => createHash('sha256').update(s).digest('hex');",
      ].join("\n");
      expect(validateDiff(cleanDiff)).toEqual([]);
    });

    it("rejects skipped/focused tests, continue-on-error, and unresolved TODO/FIXME", () => {
      const badDiff = [
        "+++ b/src/lib/example.test.ts",
        "+it.skip('hidden failure', () => {});",
        "+++ b/.github/workflows/interview-help-2.0-verification-gate.yml",
        "+    continue-on-error: true",
        "+++ b/src/lib/service.ts",
        "+// TODO: wire database later",
      ].join("\n");
      const errors = validateDiff(badDiff);
      expect(errors).toHaveLength(3);
    });

    it("rejects spoofable raw identity/role headers in API routes", () => {
      const badDiff = [
        "+++ b/src/app/api/v2/demo/route.ts",
        "+const roles = request.headers.get('x-actor-roles');",
      ].join("\n");
      const errors = validateDiff(badDiff);
      expect(errors).toHaveLength(1);
      expect(errors[0]).toContain("spoofable raw identity/role header");
    });

    it("rejects FNV-1a and MD5 placeholder hashes in source files", () => {
      const badDiff = [
        "+++ b/src/lib/seal.ts",
        "+const fnv1a = (s: string) => 2166136261;",
        "+const weak = createHash('md5').update('x').digest('hex');",
      ].join("\n");
      const errors = validateDiff(badDiff);
      expect(errors).toHaveLength(2);
    });
  });

  describe("validateTestReport", () => {
    it("passes a 100% green Vitest JSON report", () => {
      expect(
        validateTestReport({
          success: true,
          numTotalTests: 24,
          numPassedTests: 24,
          numFailedTests: 0,
          numPendingTests: 0,
          numTodoTests: 0,
        }),
      ).toEqual([]);
    });

    it("fails closed on empty, failing, or skipped test reports", () => {
      expect(validateTestReport({ success: true, numTotalTests: 0, numPassedTests: 0 }).length).toBeGreaterThan(0);
      expect(
        validateTestReport({
          success: false,
          numTotalTests: 10,
          numPassedTests: 9,
          numFailedTests: 1,
          numPendingTests: 0,
        }).length,
      ).toBeGreaterThan(0);
      expect(
        validateTestReport({
          success: true,
          numTotalTests: 10,
          numPassedTests: 9,
          numFailedTests: 0,
          numPendingTests: 1,
        }).length,
      ).toBeGreaterThan(0);
    });
  });
});

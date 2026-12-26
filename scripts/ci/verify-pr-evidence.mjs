#!/usr/bin/env node
/**
 * Fail-closed PR evidence, diff hygiene, and JSON test-report validator.
 *
 * Usage:
 *   node scripts/ci/verify-pr-evidence.mjs \
 *     [--pr-body path/to/pr-body.md] \
 *     [--diff path/to/pr.diff] \
 *     [--test-report path/to/vitest-report.json]
 */

import fs from "node:fs";
import process from "node:process";

const REQUIRED_SECTIONS = [
  "Acceptance Evidence",
  "Before-Fix / Negative-Case Proof",
  "Exact Commands & Results",
  "Checklist",
];

const MASTER_TRACKER_NUMBERS = new Set(["2", "5", "6"]);

export function validatePrBody(body) {
  const errors = [];
  if (!body || body.trim().length < 20) {
    return ["PR body is missing or empty."];
  }

  for (const section of REQUIRED_SECTIONS) {
    const pattern = new RegExp(`^#{1,4}\\s+.*${section.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`, "im");
    if (!pattern.test(body)) {
      errors.push(`Missing required PR template section: "${section}".`);
    }
  }

  const unchecked = body.match(/^\s*-\s*\[\s\]\s+.+$/gm);
  if (unchecked && unchecked.length > 0) {
    errors.push(`Found ${unchecked.length} unchecked checklist item(s) in PR body.`);
  }

  const checked = body.match(/^\s*-\s*\[[xX]\]\s+.+$/gm);
  if (!checked || checked.length < 4) {
    errors.push("PR body must contain at least 4 completed checklist items (- [x]).");
  }

  const autoCloseRegex = /\b(?:close[sd]?|fix(?:e[sd])?|resolve[sd]?)\s+#(\d+)\b/gi;
  let match;
  while ((match = autoCloseRegex.exec(body)) !== null) {
    const issueNum = match[1];
    if (MASTER_TRACKER_NUMBERS.has(issueNum)) {
      errors.push(
        `Forbidden auto-close keyword "${match[0]}" targeting master tracker Issue #${issueNum}. Use "Part of #${issueNum}" instead.`,
      );
    }
  }

  const negProofSection = body.match(
    /Before-Fix\s*\/\s*Negative-Case\s*Proof([\s\S]*?)(?:\n#{1,4}\s+|$)/i,
  );
  if (!negProofSection || negProofSection[1].trim().length < 25) {
    errors.push("Before-Fix / Negative-Case Proof section must document concrete negative test evidence.");
  }

  return errors;
}

export function validateDiff(diffText) {
  const errors = [];
  if (typeof diffText !== "string") {
    return ["Diff input is not a string."];
  }

  let currentFile = "";
  const lines = diffText.split(/\r?\n/);

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (line.startsWith("+++ b/")) {
      currentFile = line.slice("+++ b/".length).trim();
      continue;
    }
    if (!line.startsWith("+") || line.startsWith("+++")) {
      continue;
    }
    const added = line.slice(1);
    const isValidatorSelf = currentFile.startsWith("scripts/ci/verify-pr-evidence");
    const isTestFile = /\.(test|spec)\.[cm]?[jt]sx?$/.test(currentFile);
    const isDocFile = /\.(md|txt|json)$/.test(currentFile);
    const isWorkflowFile = currentFile.startsWith(".github/workflows/");
    const isApiRoute =
      currentFile.startsWith("src/app/api/") &&
      !isTestFile &&
      /\.[cm]?[jt]sx?$/.test(currentFile);
    const isSourceCode =
      /\.[cm]?[jt]sx?$/.test(currentFile) && !isTestFile && !isValidatorSelf;

    if (isValidatorSelf) {
      continue;
    }

    // (d) Hidden test skips/only & workflow continue-on-error & TODO/FIXME in added source
    if (isTestFile && /\b(?:it|test|describe)\.(?:skip|only)\s*\(/.test(added)) {
      errors.push(`${currentFile}: forbidden skipped/focused test directive: ${added.trim()}`);
    }
    if (isWorkflowFile && /continue-on-error\s*:\s*true/i.test(added)) {
      errors.push(`${currentFile}: forbidden "continue-on-error: true" in required workflow.`);
    }
    if (isSourceCode && /\b(?:TODO|FIXME)\b/.test(added)) {
      errors.push(`${currentFile}: unresolved TODO/FIXME in added source line: ${added.trim()}`);
    }

    // (e) Spoofable raw identity/role headers read directly in API handlers
    if (
      isApiRoute &&
      /\.get\s*\(\s*["'`](?:x-actor-roles|x-actor-permissions|x-actor-id|x-roles)["'`]\s*\)/i.test(
        added,
      )
    ) {
      errors.push(
        `${currentFile}: spoofable raw identity/role header read directly in API handler: ${added.trim()}`,
      );
    }

    // (f) Non-cryptographic placeholder hashes (FNV-1a, toy hashes, MD5 for auth/seal/token)
    if (
      isSourceCode &&
      !isDocFile &&
      (/\bfnv1a\b/i.test(added) ||
        /2166136261/.test(added) ||
        /createHash\s*\(\s*["'`]md5["'`]\s*\)/i.test(added))
    ) {
      errors.push(
        `${currentFile}: forbidden non-cryptographic placeholder hash (FNV-1a/MD5): ${added.trim()}`,
      );
    }
  }

  return errors;
}

export function validateTestReport(report) {
  const errors = [];
  if (!report || typeof report !== "object") {
    return ["Test report JSON is missing or invalid."];
  }

  const total =
    typeof report.numTotalTests === "number"
      ? report.numTotalTests
      : typeof report.total === "number"
        ? report.total
        : 0;
  const passed =
    typeof report.numPassedTests === "number"
      ? report.numPassedTests
      : typeof report.passed === "number"
        ? report.passed
        : 0;
  const failed =
    typeof report.numFailedTests === "number"
      ? report.numFailedTests
      : typeof report.failed === "number"
        ? report.failed
        : 0;
  const pending =
    typeof report.numPendingTests === "number"
      ? report.numPendingTests
      : typeof report.skipped === "number"
        ? report.skipped
        : 0;
  const todo = typeof report.numTodoTests === "number" ? report.numTodoTests : 0;

  if (total <= 0) {
    errors.push(`Test report has 0 total tests (total=${total}).`);
  }
  if (failed > 0) {
    errors.push(`Test report has ${failed} failing test(s).`);
  }
  if (pending > 0 || todo > 0) {
    errors.push(`Test report has ${pending} skipped and ${todo} todo test(s).`);
  }
  if (report.success === false) {
    errors.push("Test report top-level success flag is false.");
  }
  if (passed < total) {
    errors.push(`Test report passed (${passed}) is less than total (${total}).`);
  }

  return errors;
}

function parseArgs(argv) {
  const out = { prBody: null, diff: null, testReport: null };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--pr-body" && argv[i + 1]) {
      out.prBody = argv[++i];
    } else if (arg === "--diff" && argv[i + 1]) {
      out.diff = argv[++i];
    } else if (arg === "--test-report" && argv[i + 1]) {
      out.testReport = argv[++i];
    }
  }
  return out;
}

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (!args.prBody && !args.diff && !args.testReport) {
    console.error("FAIL: provide at least one of --pr-body, --diff, or --test-report.");
    process.exit(1);
  }

  const allErrors = [];

  if (args.prBody) {
    if (!fs.existsSync(args.prBody)) {
      allErrors.push(`PR body file not found: ${args.prBody}`);
    } else {
      allErrors.push(...validatePrBody(fs.readFileSync(args.prBody, "utf8")));
    }
  }

  if (args.diff) {
    if (!fs.existsSync(args.diff)) {
      allErrors.push(`Diff file not found: ${args.diff}`);
    } else {
      allErrors.push(...validateDiff(fs.readFileSync(args.diff, "utf8")));
    }
  }

  if (args.testReport) {
    if (!fs.existsSync(args.testReport)) {
      allErrors.push(`Test report file not found: ${args.testReport}`);
    } else {
      try {
        const parsed = JSON.parse(fs.readFileSync(args.testReport, "utf8"));
        allErrors.push(...validateTestReport(parsed));
      } catch (err) {
        allErrors.push(`Invalid JSON in test report: ${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  if (allErrors.length > 0) {
    console.error("VERIFICATION GATE FAILED:");
    for (const err of allErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log("VERIFICATION GATE PASSED");
}

const isCli =
  typeof process !== "undefined" &&
  Array.isArray(process.argv) &&
  process.argv[1] &&
  process.argv[1].endsWith("verify-pr-evidence.mjs");

if (isCli) {
  main();
}

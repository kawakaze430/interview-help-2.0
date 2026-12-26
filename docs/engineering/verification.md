# Engineering Verification Standards

This document defines the mandatory local and CI verification baseline for `kawakaze430/interview-help-2.0`. Every pull request targeting `main` must satisfy all checks below with zero skipped, focused, or failing tests before moving out of Draft.

## Baseline Verification Commands

Run the following commands from the repository root in order before opening or updating a ready-for-review pull request:

```bash
yarn sqlite-schema
yarn generate
npx prisma validate
yarn lint
yarn typecheck
node scripts/verify-standalone.mjs
yarn test --reporter=json --outputFile=test-report.json
node scripts/ci/verify-pr-evidence.mjs --pr-body pr-body.md --diff pr.diff --test-report test-report.json
```

### Command Responsibilities

| Command | Purpose | Pass Criteria |
| --- | --- | --- |
| `yarn sqlite-schema` | Derives `prisma/sqlite/schema.prisma` from `prisma/schema.prisma` via `prisma/sqlite/derive.ts` | Exits `0` with deterministic schema output |
| `yarn generate` | Generates Prisma clients for both PostgreSQL and SQLite schemas | Exits `0` with both clients generated |
| `npx prisma validate` | Validates Prisma schema syntax, relations, and provider constraints | Exits `0` with no validation errors |
| `yarn lint` | Runs ESLint across the codebase | Exits `0` with zero errors |
| `yarn typecheck` | Runs `next typegen && tsc --noEmit` | Exits `0` with zero TypeScript errors |
| `node scripts/verify-standalone.mjs` | Verifies standalone repo hygiene (no nested Git repos, unresolved LFS pointers, machine-specific paths, upstream API leaks, or missing vendored portal manifests) | Exits `0` and prints verified file count |
| `yarn test --reporter=json --outputFile=test-report.json` | Runs the full Vitest suite and writes a machine-readable JSON report | Exits `0`; `numTotalTests > 0`, `numFailedTests === 0`, `numPendingTests === 0`, `numTodoTests === 0` |
| `node scripts/ci/verify-pr-evidence.mjs` | Fail-closed validator for PR body structure, diff hygiene, and `test-report.json` integrity | Exits `0` and prints `VERIFICATION GATE PASSED` |

Remove local temporary artifacts such as `test-report.json`, `pr-body.md`, or `pr.diff` before committing so they are never tracked by Git.

## 4-Layer 100% Completion Checklist

A feature or fix is only complete when all four architectural layers are wired end-to-end. Partial deliveries that stop at a backend helper, a schema draft, or an unmounted component must remain in **Draft**.

1. **Layer 1 — Persistence & Schema (`prisma/`)**
   - State is stored in Prisma models backed by SQL migrations (PostgreSQL primary and derived SQLite schema via `yarn sqlite-schema`).
   - Zero volatile in-memory `Map`, `Set`, or module-global arrays used as runtime data stores or fallbacks.
   - Schema changes pass `yarn sqlite-schema`, `yarn generate`, and `npx prisma validate`.
2. **Layer 2 — Server Logic, Auth & API (`src/lib/`, `src/app/api/`)**
   - Every protected route enforces real server-side session authentication or DB-backed API key authentication and fails closed in production (`src/lib/auth/prod-guard.ts`).
   - Zero spoofable identity or authorization headers (`x-tenant-id`, `x-roles`, `x-actor-id`, `x-actor-roles`, `x-actor-permissions`) read directly by API handlers.
   - Cryptographic operations (hashing, tokens, signing, sealing) use standard WebCrypto or Node `node:crypto` primitives (never FNV-1a, toy hashes, or MD5).
   - Request payloads are validated with Zod and return structured HTTP error statuses (`400`, `401`, `403`, `404`, `409`).
3. **Layer 3 — Interactive UI & Routing (`src/app/`, `src/components/`)**
   - User-facing capabilities are mounted as reachable Next.js App Router pages with complete interactive CRUD flows (create, read, update, delete) where applicable.
   - UI components handle loading, empty, validation-error, and authorization-error states cleanly without dead links or stubbed buttons.
4. **Layer 4 — Automated Tests & Verification Evidence (`*.test.ts`, PR body)**
   - Both positive (happy-path) and negative (error, unauthorized, invalid-input, boundary) cases are covered by automated Vitest tests.
   - Zero `.skip`, `.only`, or `todo` test directives in the diff or test report.
   - Full baseline commands run cleanly and exact outputs are recorded in the PR description.

## Tracker Safety Rule

Master tracking issues (`#2`, `#5`, `#6`) coordinate multi-PR epics and must never be auto-closed by a single pull request.

- **Allowed:** `Part of #2`, `Part of #5`, `Part of #6`
- **Forbidden:** `Closes #2`, `Fixes #5`, `Resolves #6` (or any GitHub auto-close keyword targeting `#2`, `#5`, or `#6`)

`scripts/ci/verify-pr-evidence.mjs` enforces this rule fail-closed and rejects any PR body containing auto-close keywords for master tracker numbers.

## Mandatory Positive + Negative Testing Proof

Every pull request must demonstrate both sides of behavior in its automated test suite and in the PR description:

- **Positive-case proof:** Verifies the intended behavior succeeds end-to-end with persisted data, valid authentication, and expected HTTP status / UI state.
- **Before-Fix / Negative-case proof:** Documents the concrete failure mode reproduced before the fix (or the rejected invalid/unauthorized input path) and proves the test fails without the fix and passes with it. Examples include:
  - Unauthenticated or wrong-role requests rejected with `401`/`403`
  - Malformed payloads rejected with `400`
  - Cross-tenant or cross-user access denied
  - Invalid state transitions or duplicate constraints handled deterministically

PRs whose **Before-Fix / Negative-Case Proof** section is empty or generic fail `scripts/ci/verify-pr-evidence.mjs`.

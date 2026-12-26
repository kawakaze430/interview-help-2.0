<!--
  TRACKER SAFETY REMINDER:
  - Link master trackers using: Part of #2 / Part of #5 / Part of #6
  - NEVER use Closes / Fixes / Resolves on master trackers (#2, #5, #6).
  - Keep incomplete PRs (missing any of the 4 layers or failing any check) in Draft.
-->

## Summary

- **Tracker:** `Part of #<tracker>`
- **Scope:** Briefly describe the single focused change delivered on top of `main`.

## Acceptance Evidence

| Requirement / Layer | Implementation Path(s) | Verification Proof (Test / Route / Check) | Status |
| --- | --- | --- | --- |
| Layer 1 — Persistence & Prisma Schema | `prisma/...` or N/A | `yarn sqlite-schema`, `yarn generate`, `npx prisma validate` | Pass |
| Layer 2 — Server Logic, Auth & API | `src/lib/...`, `src/app/api/...` | Positive + negative Vitest suites | Pass |
| Layer 3 — Interactive App Router UI | `src/app/...`, `src/components/...` | Mounted route & interactive CRUD flow verified | Pass |
| Layer 4 — Automated Tests & Hygiene | `*.test.ts`, `scripts/verify-standalone.mjs` | Zero skipped/focused tests, standalone check clean | Pass |

## Before-Fix / Negative-Case Proof

Document the concrete failure mode reproduced before this change (or the rejected unauthorized/invalid-input negative cases) and cite the exact test names proving failure before the fix and pass after:

- **Before fix / failure condition:** `<describe exact error, status code, or broken behavior>`
- **Negative-case test(s):** `<file.test.ts :: test name>` verifying expected rejection (`400`/`401`/`403`/`404`/`409` or invariant guard)

## Exact Commands & Results

```text
yarn sqlite-schema                                                -> PASS
yarn generate                                                     -> PASS
npx prisma validate                                               -> PASS
yarn lint                                                         -> PASS
yarn typecheck                                                    -> PASS
node scripts/verify-standalone.mjs                                -> PASS
yarn test --reporter=json --outputFile=test-report.json           -> PASS (X/X passed, 0 failed, 0 skipped)
node scripts/ci/verify-pr-evidence.mjs --pr-body ... --diff ...   -> VERIFICATION GATE PASSED
```

## Checklist

- [ ] All 4 layers (Persistence, Backend/Auth, Interactive UI, Tests/Evidence) are 100% complete — or this PR remains in **Draft**.
- [ ] Tracker links use `Part of #<tracker>` and do **not** auto-close master trackers (`#2`, `#5`, `#6`).
- [ ] Zero volatile in-memory `Map`/`Set` runtime adapters were introduced; persistent state uses Prisma + SQL migrations.
- [ ] Zero hardcoded secrets and zero spoofable raw identity headers (`x-tenant-id`, `x-roles`, `x-actor-*`) were added.
- [ ] Cryptographic operations use real WebCrypto or Node `node:crypto` primitives (no FNV-1a or MD5).
- [ ] Positive and negative test cases pass with zero `.skip`, `.only`, or `todo` directives.
- [ ] Zero unresolved `TODO`/`FIXME` comments in added source lines and zero `continue-on-error: true` in required workflows.
- [ ] `node scripts/verify-standalone.mjs` and `node scripts/ci/verify-pr-evidence.mjs` both pass cleanly.

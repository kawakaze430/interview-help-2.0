# Engineering Controls Inventory

This document catalogs all active in-repo and host-side governance, CI, security, and branch-protection controls for `kawakaze430/interview-help-2.0`.

## 1. In-Repo Automated Verification & CI Controls

| Control | Path | Enforcement Mechanism | What It Prevents |
| --- | --- | --- | --- |
| PR Evidence & Diff Gate | `scripts/ci/verify-pr-evidence.mjs` | Executed in CI (`Interview Help 2.0 Verification Gate`) and locally before PR submission | Missing PR evidence sections, unchecked checklists, auto-closing master trackers (`#2`, `#5`, `#6`), skipped/focused tests (`.skip`/`.only`), `continue-on-error: true` in workflows, unresolved `TODO`/`FIXME` in added source, spoofable `x-actor-*`/`x-roles` headers in `src/app/api/`, non-cryptographic hashes (FNV-1a/MD5), and incomplete Vitest JSON reports |
| Standalone Hygiene Verifier | `scripts/verify-standalone.mjs` | Executed in CI and locally | Nested Git repositories (`.gitmodules`), unresolved Git LFS pointers, machine-specific filesystem paths, upstream API leaks in `src/`, and missing vendored portal manifests |
| Prisma Schema & Dual-Client Gate | `prisma/schema.prisma`, `prisma/sqlite/derive.ts` | `yarn sqlite-schema`, `yarn generate`, `npx prisma validate` | Schema drift between PostgreSQL and SQLite, invalid Prisma definitions, stale generated clients |
| Static Analysis & Type Safety | `package.json` (`lint`, `typecheck`) | `yarn lint` and `yarn typecheck` (`next typegen && tsc --noEmit`) | Lint violations, Next.js route/type mismatches, TypeScript regressions |
| Full Test Suite + JSON Report | `package.json` (`test`) | `yarn test --reporter=json --outputFile=test-report.json` | Failing, skipped, pending, or zero-test runs |
| Required GitHub Workflow | `.github/workflows/` | GitHub Actions check `Interview Help 2.0 Verification Gate` | Merging code that has not passed the full automated verification pipeline |

## 2. Runtime Security & Authentication Controls

| Control | Path | Enforcement Mechanism | What It Prevents |
| --- | --- | --- | --- |
| Production Auth Guard | `src/lib/auth/prod-guard.ts` | Fail-closed runtime guard enforced in production mode | Weak/missing auth secrets, dev-only bypasses leaking into production, unauthenticated access to protected endpoints |
| Diff-Level Header Spoofing Check | `scripts/ci/verify-pr-evidence.mjs` | Fail-closed static check on `src/app/api/` diffs | Direct trust of spoofable `x-roles`, `x-actor-id`, `x-actor-roles`, and `x-actor-permissions` headers |
| Cryptographic Primitive Enforcement | `scripts/ci/verify-pr-evidence.mjs`, `AGENTS.md` | Automated diff check + code review | Use of FNV-1a, toy hash constants, or MD5 instead of WebCrypto or Node `node:crypto` |

## 3. Repository Policy & Ownership Controls

| Control | Path | Owner / Scope | Purpose |
| --- | --- | --- | --- |
| Code Ownership Rules | `CODEOWNERS` | `@kawakaze430` | Requires maintainer review on `.github/workflows/`, `scripts/ci/`, `ci/`, `docs/engineering/`, `src/lib/auth/`, `prisma/`, `AGENTS.md`, and `CONTRIBUTING.md` |
| Contributor & Agent Standing Rules | `AGENTS.md` | All human contributors and AI agents | Codifies the 4-layer 100% completion rule, persistence invariants, security rules, tracker safety, and mandatory verification gate |
| Contributor Policy | `CONTRIBUTING.md` | All contributors | Requires issue-first feature alignment, provider/job-source privacy rules, and human review of AI-assisted changes |
| Pull Request Template | `.github/pull_request_template.md` | All pull requests | Enforces Acceptance Evidence table, Before-Fix / Negative-Case Proof, Exact Commands & Results, 8-item checklist, and `Part of #<tracker>` discipline |
| Verification & Incident Docs | `docs/engineering/verification.md`, `docs/engineering/incidents.md` | Engineering governance | Single source of truth for verification commands and historical root causes |

## 4. Host-Side GitHub Branch Protection & Governance Scripts

These scripts are executed from an authenticated maintainer workstation with the GitHub CLI (`gh`) to synchronize repository-level settings on GitHub:

| Control | Path | Target | Enforcement Details |
| --- | --- | --- | --- |
| Main Branch Ruleset Definition | `ci/main-rules.json` | `kawakaze430/interview-help-2.0` (`refs/heads/main`) | Requires `Interview Help 2.0 Verification Gate` status check (strict/up-to-date), PR review (`required_approving_review_count: 1`, `require_code_owner_review: true`, `dismiss_stale_reviews_on_push: true`), blocks force-pushes (`non_fast_forward`), and blocks branch deletion (`deletion`) |
| Branch Protection Installer | `ci/protect-main.sh` | GitHub Rulesets API (`gh api`) | Idempotently creates or updates the `main` branch protection ruleset from `ci/main-rules.json` |
| Standing Guide Issue Template | `ci/standing-guide-issue.md` | GitHub Issues | Canonical pinned/standing governance issue body for contributors and agents |
| Standing Guide Issue Installer | `ci/install-standing-guide.sh` | GitHub Issues CLI (`gh issue`) | Idempotently creates or updates the standing governance guide issue on `kawakaze430/interview-help-2.0` |

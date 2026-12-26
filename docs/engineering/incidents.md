# Engineering Incidents & Root-Cause Catalog

This catalog records concrete engineering, security, and delivery defects uncovered during the Phase 0 audit of `interview-help-2.0` and open pull requests `#1`, `#3`, and `#4`, along with the permanent controls installed to prevent recurrence.

---

## INC-001: Shared-File Merge Conflict Cluster in `src/lib/usage.ts` (PR #1 vs. PR #4)

- **Observed Symptom:** Parallel feature branches in PR `#1` and PR `#4` independently modified `src/lib/usage.ts` with incompatible accounting logic and export signatures, creating a recurring merge conflict cluster and blocking clean rebases onto `main`.
- **Affected Paths:** `src/lib/usage.ts`, call sites in `src/app/api/`
- **Root Cause:** Multiple uncoordinated branches stacked unrelated quota, metering, and usage-tracking concerns into a single shared module without a sequenced base contract or branch-hygiene discipline.
- **Permanent Prevention Controls:**
  - Every pull request must branch cleanly from `main` with a single scoped responsibility (documented in `CONTRIBUTING.md` and `AGENTS.md`).
  - Shared core libraries require serialized contract updates or cleanly separated domain modules before dependent feature PRs branch.
  - Required CI gate (`Interview Help 2.0 Verification Gate`) enforces up-to-date branch checks (`strict_required_status_checks_policy: true`) via `ci/main-rules.json`.

---

## INC-002: Volatile In-Memory `Map` Runtime Adapters Replacing Prisma/SQL Persistence

- **Observed Symptom:** Earlier prototype branches stored application records, sessions, or metering state in module-scoped JavaScript `Map` instances rather than Prisma models backed by SQL migrations. Data vanished on server restart, broke multi-instance deployments, and diverged from `prisma/schema.prisma`.
- **Affected Paths:** `prisma/schema.prisma`, `prisma/sqlite/schema.prisma`, `src/lib/`
- **Root Cause:** Prototype shortcuts bypassed schema design, SQLite derivation (`yarn sqlite-schema`), and Prisma client generation (`yarn generate`) to ship partial backend routes quickly.
- **Permanent Prevention Controls:**
  - `AGENTS.md` and `docs/engineering/verification.md` enforce the 4-layer 100% completion rule: Layer 1 requires real Prisma models and migrations with zero volatile in-memory runtime adapters.
  - `CODEOWNERS` requires `@kawakaze430` review on all `prisma/` changes.
  - Baseline CI runs `yarn sqlite-schema`, `yarn generate`, and `npx prisma validate` on every PR.

---

## INC-003: Spoofable Raw Identity & Role Headers in API Routes

- **Observed Symptom:** Prototype API handlers trusted caller-supplied raw HTTP headers (`x-tenant-id`, `x-roles`, `x-actor-id`, `x-actor-roles`, `x-actor-permissions`) to determine tenant scope and actor privileges instead of resolving identity from server-side sessions or database-backed API keys.
- **Affected Paths:** `src/app/api/**`, `src/lib/auth/prod-guard.ts`
- **Root Cause:** Local development shortcuts leaked into route handlers without a fail-closed production authentication guard or automated diff check.
- **Permanent Prevention Controls:**
  - `scripts/ci/verify-pr-evidence.mjs` scans added lines under `src/app/api/` and fails closed whenever raw `x-actor-roles`, `x-actor-permissions`, `x-actor-id`, or `x-roles` headers are read directly.
  - `src/lib/auth/prod-guard.ts` enforces fail-closed production authentication invariants and is protected by `CODEOWNERS` (`src/lib/auth/` -> `@kawakaze430`).
  - `AGENTS.md` prohibits spoofable identity headers (`x-tenant-id`, `x-roles`, and `x-actor-*`) and requires real server-side session or DB-backed API key resolution plus negative-case `401`/`403` tests.

---

## INC-004: Unmounted UI Features Lacking Interactive App Router CRUD Pages

- **Observed Symptom:** Several audited feature branches added backend routes or standalone React components that were never wired into Next.js App Router pages or navigation, leaving users with no interactive CRUD interface to create, inspect, edit, or delete records.
- **Affected Paths:** `src/app/**`, `src/components/**`
- **Root Cause:** PRs were marked ready for review after backend unit tests passed without verifying end-to-end UI mounting and interactive workflows.
- **Permanent Prevention Controls:**
  - `docs/engineering/verification.md` and `AGENTS.md` require all four layers (Persistence, Backend/Auth, Interactive App Router UI, Automated Tests) before a PR leaves Draft.
  - `.github/pull_request_template.md` requires explicit Acceptance Evidence mapping each requirement to mounted UI routes and verified automated tests.

---

## INC-005: Missing PR Evidence & Diff Verification Gate in `.github/workflows/`

- **Observed Symptom:** Pull requests could be opened and reviewed without structured acceptance evidence, without negative-case test proof, with skipped/focused tests, with unresolved `TODO`/`FIXME` markers, with non-cryptographic placeholder hashes, or with auto-close keywords targeting master tracking issues (`#2`, `#5`, `#6`).
- **Affected Paths:** `.github/workflows/`, `scripts/ci/verify-pr-evidence.mjs`, `.github/pull_request_template.md`, `ci/main-rules.json`
- **Root Cause:** Repository workflows lacked a fail-closed policy and evidence gate, and `main` lacked a host-side GitHub ruleset requiring that gate before merge.
- **Permanent Prevention Controls:**
  - `scripts/ci/verify-pr-evidence.mjs` validates PR body sections, checklist completion, master tracker safety (`Part of #2/#5/#6`), diff hygiene (no `.skip`/`.only`, no `continue-on-error: true`, no `TODO`/`FIXME` in added source, no spoofable auth headers, no FNV-1a/MD5 hashes), and `test-report.json` completeness.
  - `.github/pull_request_template.md` standardizes the required evidence sections and 8-item checklist.
  - `CODEOWNERS` protects `.github/workflows/`, `scripts/ci/`, `ci/`, and `docs/engineering/` under `@kawakaze430`.
  - `ci/main-rules.json` and `ci/protect-main.sh` enforce the `Interview Help 2.0 Verification Gate` status check, PR reviews, and force-push/deletion blocks on `main`.

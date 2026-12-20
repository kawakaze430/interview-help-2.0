# AGENTS.md — Standing Engineering Rules for Contributors & AI Agents

These standing rules apply to every human contributor and every AI coding agent operating on `kawakaze430/interview-help-2.0`. Pull requests that violate any rule below must remain in **Draft** or will be rejected by CI and maintainer review.

## 1. The 100% 4-Layer Completion Rule

Every feature or bug fix ready for review must be complete across all four layers:

1. **Persistence (`prisma/`):** Backed by real Prisma models and SQL migrations (with derived SQLite schema updated via `yarn sqlite-schema` and clients generated via `yarn generate`).
2. **Backend & Auth (`src/lib/`, `src/app/api/`):** Validated with Zod, authenticated via real server-side sessions or DB-backed API keys, and protected by fail-closed production guards (`src/lib/auth/prod-guard.ts`).
3. **Interactive UI (`src/app/`, `src/components/`):** Mounted in Next.js App Router pages with complete, reachable interactive CRUD flows and proper loading/error/empty states.
4. **Tests & Evidence (`*.test.ts`, PR body):** Automated positive and negative Vitest coverage with zero skipped/focused tests and complete PR evidence.

If any layer is unfinished, keep the pull request in **Draft**.

## 2. Persistence Invariants

- **Zero volatile in-memory runtime adapters:** Never use module-scoped `Map`, `Set`, or in-memory arrays as runtime data stores, session stores, or silent fallbacks for database tables.
- **Keep PostgreSQL and SQLite schemas synchronized:** Any edit to `prisma/schema.prisma` must be followed by `yarn sqlite-schema`, `yarn generate`, and `npx prisma validate`.
- **Portable queries only:** Write Prisma queries compatible with both PostgreSQL and SQLite targets supported by this repository.

## 3. Security & Cryptography Invariants

- **Zero hardcoded secrets:** Never commit API keys, JWT secrets, passwords, tokens, or fallback signing keys in source code, tests, or configuration.
- **Zero spoofable identity headers:** Never trust raw request headers (`x-tenant-id`, `x-roles`, `x-actor-id`, `x-actor-roles`, `x-actor-permissions`) for authentication, tenant scoping, or authorization in `src/app/api/`. Always resolve identity from verified server-side sessions or database-backed API keys.
- **Real cryptography only:** Use WebCrypto (`crypto.subtle`) or Node `node:crypto` (`createHash('sha256')`, `createHmac`, `scrypt`, `randomBytes`, `timingSafeEqual`) for hashing, tokens, signing, and sealing. Never use FNV-1a, toy hash functions, or MD5 for security-sensitive operations.
- **Fail-closed production guards:** Maintain and respect `src/lib/auth/prod-guard.ts`; never add silent development bypasses that can activate in production.

## 4. Tracker Safety & Git Discipline

- **Master tracker safety (`Part of #<tracker>`):** Always link master tracking issues with `Part of #2`, `Part of #5`, or `Part of #6`. **Never** use `Closes`, `Fixes`, or `Resolves` against `#2`, `#5`, or `#6`.
- **One scoped change per PR:** Branch directly from `main`, not from another open feature PR. Avoid piling unrelated changes into shared modules such as `src/lib/usage.ts`.
- **Repository hygiene:** Never commit machine-specific filesystem paths, unresolved `TODO`/`FIXME` comments in added source lines, `.skip`/`.only` test directives, `continue-on-error: true` in required workflows, or temporary report files.

## 5. Mandatory Verification Gate

Before marking any pull request ready for review, run the full baseline gate and record exact commands and results in the PR description:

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

For full verification criteria and incident history, see:
- `docs/engineering/verification.md`
- `docs/engineering/incidents.md`
- `docs/engineering/controls.md`
- `CONTRIBUTING.md`

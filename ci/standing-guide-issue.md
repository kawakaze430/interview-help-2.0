# Standing Engineering Governance Guide — Interview Help 2.0

This pinned governance guide defines the non-negotiable standards for every contributor and AI agent working on `kawakaze430/interview-help-2.0`.

## 1. 4-Layer 100% Completion Rule

No pull request may leave **Draft** unless all four layers are wired end-to-end:

1. **Persistence (`prisma/`):** Real Prisma models and SQL migrations (`yarn sqlite-schema` + `yarn generate` + `npx prisma validate`). Zero volatile in-memory `Map`/`Set` runtime adapters.
2. **Backend & Auth (`src/lib/`, `src/app/api/`):** Zod validation, real server-side sessions or DB-backed API keys, fail-closed `src/lib/auth/prod-guard.ts`, real WebCrypto / Node `node:crypto` primitives, zero hardcoded secrets, zero spoofable headers (`x-tenant-id`, `x-roles`, `x-actor-*`).
3. **Interactive UI (`src/app/`, `src/components/`):** Mounted Next.js App Router pages with complete interactive CRUD flows and proper loading/error/empty states.
4. **Tests & PR Evidence (`*.test.ts`, PR body):** Both positive and negative Vitest cases with zero `.skip`/`.only`/`todo` tests and complete PR evidence.

## 2. Master Tracker Safety Rule

- Always reference master tracking issues with **`Part of #2`**, **`Part of #5`**, or **`Part of #6`**.
- **Never** write `Closes`, `Fixes`, or `Resolves` against `#2`, `#5`, or `#6`.

## 3. Mandatory Verification Gate

Every PR targeting `main` must pass the `Interview Help 2.0 Verification Gate` status check and run this exact baseline locally:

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

## 4. Reference Documentation

- `AGENTS.md` — Standing rules for human contributors and AI agents
- `CONTRIBUTING.md` — Issue-first feature workflow and privacy requirements
- `docs/engineering/verification.md` — Baseline commands, 4-layer checklist, and negative-case proof requirements
- `docs/engineering/incidents.md` — Audit incident and root-cause catalog
- `docs/engineering/controls.md` — In-repo CI, security, CODEOWNERS, and branch-protection controls inventory
- `.github/pull_request_template.md` — Required PR structure and 8-item checklist

# Adding a Studio practice workflow

Use the interview story map and executive decision drill as worked examples. Start at the current main branch. Keep each feature in its own pull request and link the appropriate tracker with “Part of”.

## Trace one actual user journey

The decision drill starts from the Studio navigation. A candidate chooses a brief, asks clarifying questions, writes a decision, reviews the evidence and responds to a follow-up. After saving a revision they can reload the record, see the same answers and archive it. The exercise uses a versioned local rubric. It makes no model call.

For another feature, choose the equivalent first action, domain decision, persisted outcome and user correction. A sample payload can check connectivity. It cannot demonstrate this journey.

## Change one feature

1. Locate its entry in `src/lib/prod/paths.ts`, the repository in the corresponding batch and the two existing migration histories. Reuse the feature model when possible. Migrate both engines for new fields and regenerate the derived schema.
2. Start with a pure evaluator. Use a bounded Zod input, meaningful validation errors and a typed result. Keep the evidence that contributed to a decision. For an example, see `src/lib/prod/f53-exec-ambiguity-drill.ts`. Define what happens on missing data, conflicting edits and service failure.
3. For a saved exercise, bind both route families to the same set of handlers. The `practice` helper supports author-owned records with a versioned result and one charge on creation. Filter history by author and workspace before limiting. Use a dedicated service for other lifecycles, external side effects or shared editing.
4. Return a real exercise screen from the route under `src/app/(app)/prod-studio/`. Link it by setting the corresponding tab's `page`. Use the editor for history, revision selection, save, retry and archive. Give every field an accessible label. Show which revision produced the feedback. Make destructive and external actions explicit.
5. Exercise the negative case first. The decision drill tests an answer that jumps to a solution, repeated questions, a second turn and evidence in the revised score. Make the browser test perform a real save. Check the actual saved result, then reload or revise it and archive the test record.
6. Confirm the diff contains the intended feature and inspect its interaction with other merged workflows. Update the PR with the result for that exact commit and keep the tracker open for other features.

## Verify the decision drill

Use the repository's supported Node and Yarn versions and an isolated development database. Run the following after installing dependencies and generating the clients.

```sh
yarn vitest run src/lib/prod/f53-exec-ambiguity-drill.test.ts
yarn vitest run src/lib/prod/f53-exec-ambiguity-drill.db.test.ts
yarn vitest run 'src/app/(app)/prod-studio/exec-ambiguity-drill/exec-ambiguity-drill.test.tsx'
yarn build
yarn test:e2e e2e/exec-ambiguity-drill.spec.ts
```

Run the full checks in AGENTS.md and the CI workflow as well. Verify PostgreSQL and SQLite. Inspect the browser and coverage results separately from the PR template check. A passing policy check alone does not execute the new feature suite.

## Evidence for review

Record the exact commit, tracker requirement, affected routes, persistence changes and the user-visible outcome. Include a reproducible negative case, commands with observed results, links to CI and any excluded tests. Check the description against the repository validator. Never claim an external integration was exercised when the run used a local fixture.

# Short round after `8be9134` — simplify MySQL verification

Make a correct result easy to verify. A normal edit should need one focused check. A completed change should need one full verification. Keep all changes under `packages/node-sql-parser`. Start with the [runbook](FAST_PARSER.md) and record results in the [checklist](BENCH_TODO_STATUS.md).

## 1. Build a trustworthy reference

- Add `npm run build:mysql:peggy` alongside the normal MySQL build. Reuse the [Rollup configuration](rollup.config.js), grammar expansion, parser API and options. Bind `mysql` directly to `grammar.parse`. Exclude the fast parser from the bundle and verify that from the build's module list. Write to an ignored staging directory. Leave the release and tracked baseline untouched.
- Reproduce the [starting comparison](BENCH_TODO_STATUS.md#starting-evidence). Review the old-to-new differences once, grouped by cause. Keep independent expected trees and rejection tests for the corrections. A shared bug can pass a differential test.
- Correct demonstrated grammar errors in Peggy while it serves production fallbacks. Fix affected fast paths in the same change. Limit this round to the [known correctness checks](FAST_PARSER.md#correctness-checks) needed for a reliable baseline. Use MySQL 8.4 evidence and the consumer contract to decide disagreements. Avoid expanding the supported grammar.

## 2. Refresh once and delete the workarounds

- Generate the reference bundle, compressed `astify` outcomes and [identity](bench/baseline/identity.json) together from the reviewed Peggy-only build. Keep the workload SQL, IDs, order and multiplicity fixed. Commit the refreshed artifacts with their provenance. Update dependent fixture identities and expected totals. Keep the original speed reference accessible separately.
- Compare raw outcomes directly. Remove `bench/approved-corrections.json`, approval writers, checked-only comparison branches, nested-list projections and their special timing flags. Migrate affected suites to the new reference. Retain their useful assertions and independent regression inputs. Replace tests of deleted machinery with small tests proving the simpler checks fail on real changes.
- Store the actual `astify` result, including array shape and errors. Nested query wrappers no longer carry `tableList` or `columnList`. Fail if those fields return there. Never strip fields to manufacture equality. Preserve and separately verify top-level `parse()` metadata and list APIs.

## 3. Shorten the edit loop

- Give the next agent one quick command and one final command. Reuse existing scripts where possible. Make focused reruns by test file or failing ID straightforward. See the [verification workflow](FAST_PARSER.md#verification-workflow).
- Time the existing quick path before editing. Measure the new quick path and final stages on the same machine. Remove duplicate builds, repeated sweeps, unnecessary process launches and large success logs. Keep failures actionable. Demonstrate a shorter routine check with equivalent targeted assertions.
- Update these instructions to match the commands that shipped. Stop once the [acceptance checks](BENCH_TODO_STATUS.md) pass. Defer fallback batches, lexer and AST optimization, broad coverage campaigns, Peggy retirement and parser speed trials to later rounds.

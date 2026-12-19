# MySQL verification runbook

Run from `packages/node-sql-parser` with Node 24 and the package lockfile. Use `npm ci` on a fresh checkout. This [short round](BENCH_TODO.md) replaces the old comparison workflow. The commands marked **to add** are deliverables. Update this page when they exist.

## Before editing

```bash
set -e
node --version
node bench/manifest.mjs verify
node bench/fixture-manifest.mjs verify
time npm run test:mysql:quick
```

Save the starting revision and elapsed time. Keep the [workload identity](bench/manifest.identity.json) fixed. Use the previous run's [evidence](BENCH_TODO_STATUS.md#starting-evidence) to avoid repeating historical experiments.

## Correctness checks

Test these with small examples before accepting a new reference. Use the same public options on the release and Peggy-only builds. Check both APIs where applicable.

- **Nested queries.** `SELECT x FROM (SELECT x FROM t) s` should have no lists on the nested wrapper. Verify the outer `parse()` result still reports the table and column. Keep tests for `tableList()`, `columnList()` and `whiteListCheck()`. Cover a CTE, an expression subquery and a multi-statement result.
- **Existing corrections.** Keep explicit assertions for `0 && 0 || 1` with `PIPES_AS_CONCAT` off, invalid `TRIM()` and `TRIM(a,b)`, valid `TRIM(a)`, incomplete `CREATE TABLE t AS` and valid `CREATE TABLE t AS SELECT 1`. Retain signed LIKE, decimal precision and invalid boolean payload tests. Diagnose syntax separately from name resolution and execution errors.
- **CHARACTER.** Compare `CREATE TABLE t (c CHARACTER)` with the same type followed by `/* varying */`. An ordinary comment must not change the result. Use the parsed type keyword instead of searching matched text. Check actual `CHARACTER VARYING` with and without a length.
- **Mixed UNION.** For `(SELECT 2) UNION ALL SELECT 1 LIMIT 1`, the limit applies to the combined result. Check trailing ORDER BY too, including a first branch with its own limit. Verify the AST against [DynamoSQL's UNION reader](https://github.com/jim-lake/dynamosql/blob/master/apps/dynamosql/src/lib/helpers/union.ts#L35-L61). Preserve branch-local clauses. Keep any required adjustment small and package-local.

When resolving a discrepancy, record the smallest SQL, MySQL 8.4 version and mode, expected meaning and test. If evidence is inconclusive, report it and keep the disputed change out of the refresh. Never turn candidate output into expected output.

## Reference refresh

1. **To add** — `npm run build:mysql:peggy`. Use the normal [MySQL variant](rollup.config.js) with direct grammar dispatch. Disabling successful fast hits with a runtime flag does not demonstrate an independent build. Verify a known fallback still parses in the reference with `MYSQL_FAST_ONLY_TRAP=1`.
2. Provide an explicit refresh operation with a read-only preview and an intentional write step. Stage the bundle, compressed [oracle](bench/oracle.mjs) and identity. Use stable paths and compression, record grammar/build provenance, and validate hashes and counts. Include the fixture manifest's reference hash. Fail on source or manifest mismatches. Ignore or invalidate stale local oracle copies.
3. Review changes against the preceding reference by ID and cause. Print totals and a few minimal examples. Reuse the existing correction evidence for this one transition. Commit the reviewed artifacts together. Retain the old speed control via its [pinned Git revision](https://github.com/jim-lake/dynamosql/tree/8be91348ed077ccade947c41120ec87c6458e945/packages/node-sql-parser/bench/baseline) and hash. Keep its own expected totals if timing it later.
4. For future fast-parser-only edits, reuse the committed reference. Refresh only after a reviewed reference change. Normal tests must fail on drift. Keep strict identity, order and exact outcome checks. Do not require a live MySQL server for routine verification.

## Verification workflow

| When | Command | Work |
| --- | --- | --- |
| One failing case | `node --import tsx difftest/fast-only.mts` or the affected suite | Reuse a current build. Rebuild after source changes. Include the failing ID and rerun command in the failure summary. |
| During edits | `npm run test:mysql:quick` | Build MySQL once and run a deterministic subset covering the corrections, guards, metadata, positive fast hits and a deliberate fallback. No baseline recording, full corpus, coverage or timing. |
| Before handoff | `npm run verify:mysql` **to add** | Run the complete checks below once. Exit nonzero on failure. Report stage times, build hashes and counts. |

For the final command, reuse [package scripts](package.json) and simplify [the gate driver](bench/gates.mjs). Build and type-check once. Include package tests, strict generated guards, both differential halves, workload and fixture comparisons, route checks, corpus guards, generated variants and edge cases. Verify the release against the committed reference and check that current grammar sources still produce that reference. Reuse results only when build, inputs, API and options match. Keep the distinct full `parse` checks.

Fold former approval checks into independent regression tests. Remove duplicate projections, repeated successful-output serialization and dependencies on the newest ignored run directory. Keep representative failures plus totals. Use one small timing-worker smoke check to verify default totals. Leave CPU profiles, classifier runs, coverage sweeps, paired speed benchmarks and historical replays off the routine path.

Finish with `git diff --check` and the [handoff table](BENCH_TODO_STATUS.md#handoff). Report verification wall time separately from parser throughput.

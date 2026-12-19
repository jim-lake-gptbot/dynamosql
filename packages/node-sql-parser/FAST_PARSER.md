# MySQL verification runbook

Run from `packages/node-sql-parser` with Node 24 and the package lockfile. Use `npm ci` on a fresh checkout. This page describes the commands that shipped in the [short round](BENCH_TODO.md). Results are recorded in the [checklist](BENCH_TODO_STATUS.md).

## Commands

| When | Command | Work |
| --- | --- | --- |
| One failing check | the `rerun:` line printed with the failure, for example `node --import tsx difftest/corrections.mts [build]` | Runs one check file. Reuses the current build. Rebuild first after source changes. |
| During edits | `npm run test:mysql:quick` | Builds only when `build/mysql.*` is older than `src/`, `pegjs/`, `scripts/`, the rollup configs or `package.json` (`bench/ensure-build.mjs`). Then runs `reference.mjs verify`, `corrections`, `compare-selftest`, `astify-meta`, `peggy-recover`, `nested-lists` and `fast-hits` in one process (`difftest/quick.mts`). About 4 s warm and 8 s after a rebuild. |
| Before handoff | `npm run verify:mysql` | Builds the release and the Peggy-only bundle once, then runs every stage in `bench/verify.mjs`. Exits nonzero if any stage fails, and prints stage times, build hashes, reference identity and counts. About 200 s on 2 CPUs. |

Quick runs `corrections` against `NODE_SQL_PARSER_BUILD` when that variable is set. The other quick checks use `build/mysql.mjs`.

## Reference

The committed reference lives in `bench/reference/`: `mysql.mjs` (the Peggy-only bundle), `oracle.jsonl.gz` (raw `astify` outcomes for every workload ID, in manifest order) and `identity.json` (hashes, counts, grammar provenance). The old speed control stays in `bench/baseline/` and is timed against its own totals.

```bash
npm run build:mysql:peggy      # Peggy-only bundle in bench-results/peggy-build/, fast parser excluded
npm run reference:preview      # read-only: stages outcomes, prints totals and old-to-new causes
npm run reference:write        # intentional write of bench/reference/ and the fixture manifest binding
npm run reference:verify       # hashes, counts, order, manifest binding, nested-list scan
npm run reference:verify -- --grammar   # also rebuilds from current grammar sources
```

Refresh only after a reviewed reference change. Fast-parser-only edits reuse the committed reference. Repeating `reference:write` from the same source leaves no tracked diff. Bundle byte-reproducibility depends on the same toolchain.

`astify` results are stored as returned. Nested query wrappers carry no `tableList` or `columnList`, and `verify` fails if those keys return. Top-level `parse()` still reports both lists.

## What `verify:mysql` covers

Each population is swept once against the reference:

| Population | Cases | Stage |
| --- | ---: | --- |
| Workload | 25,610 | `gates` compare |
| Generated variants | 115,990 | `gates` semantics |
| Fixtures (`astify` and `parse`) | 3,603 | `peggy-vs-release --only fixtures,edge,parse` |
| Edge cases | 10 | `gates` edge and `peggy-vs-release` |

Other stages: lint, type check, mocha (alone), `test:types:mysql`, `reference verify --grammar --peggy-bundle`, `corrections` on both builds, `compare-selftest`, `astify-meta`, `peggy-recover`, `b84`, `nested-lists`, `fast-hits`, route and fixture-route checks, corpus guards, and one timing-worker smoke check (alone). Run `node bench/peggy-vs-release.mjs` with no arguments for the full six-way sweep.

`VERIFY_CANDIDATE_BUILD=<path>` points the release under test at another bundle. Use it to prove a failing build fails.

## Correctness checks

`difftest/corrections.mts` holds hand-written expectations. It runs on both builds. Check new cases against MySQL 8.4 first, and diagnose syntax separately from name resolution and execution errors.

- `0 && 0 || 1` with `PIPES_AS_CONCAT` off parses with `||` outermost.
- `TRIM()` and `TRIM(a,b)` are rejected. `TRIM(a)` parses.
- `CREATE TABLE t AS` is rejected. `CREATE TABLE t AS SELECT 1` parses.
- `CHARACTER /* varying */` equals `CHARACTER`. `CHARACTER VARYING` without a length is rejected.
- For a parenthesized first branch, trailing `ORDER BY` and `LIMIT` of a union sit in the head's `_orderby` and `_limit`. Branch-local clauses stay in the branch. This matches [DynamoSQL's UNION reader](https://github.com/jim-lake/dynamosql/blob/master/apps/dynamosql/src/lib/helpers/union.ts#L35-L61).
- Nested query wrappers have no lists for a derived table, a CTE, an expression subquery and a multi-statement input. `parse()`, `tableList()`, `columnList()` and `whiteListCheck()` still work.

`difftest/compare-selftest.mts` shows the comparison fails on a changed AST, a changed rejection, a missing, duplicate or reordered ID, and a restored nested list.

When resolving a discrepancy, record the smallest SQL, the MySQL 8.4 version and mode, the expected meaning and the test. If evidence is inconclusive, report it and keep the disputed change out of the refresh. Never turn candidate output into expected output.

## Known gaps

- `bench/corpus-check.mjs` crashes on `ts.ScriptTarget` (TypeScript 7 has no compiler API export). It is not part of `verify:mysql`. `difftest/corpus-guards.mts` is.
- `difftest/nested-projection.mts` is still imported by about 100 `difftest/b*.mts` files, and two classifiers are still imported by six difftests. Retire them in a later round.

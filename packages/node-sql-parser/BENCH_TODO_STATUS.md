# MySQL verification checklist

This round starts at [8be9134](https://github.com/jim-lake/dynamosql/commit/8be91348ed077ccade947c41120ec87c6458e945). Use the [work order](BENCH_TODO.md) and [runbook](FAST_PARSER.md). Keep this page short. The [previous experiment log](https://github.com/jim-lake/dynamosql/blob/8be91348ed077ccade947c41120ec87c6458e945/packages/node-sql-parser/BENCH_TODO_STATUS.md) remains available for historical detail.

## Starting evidence

A temporary Peggy-only build from `8be9134` gave the following results against the release (`caae8776c240`). These measurements are a starting point. Reproduce the comparisons as part of the migration and account for any subsequent intentional changes.

| Population | Cases | Raw Peggy-only vs release differences |
| --- | ---: | ---: |
| DynamoSQL workload | 25,610 | 0 |
| Generated variants | 115,990 | 0 |
| MySQL fixtures | 3,596 | 0 |
| Edge cases | 10 | 0 |

The two builds also agreed on full `parse()` results for the workload and fixtures. The fixed workload has 23,198 distinct SQL strings, 25,602 successes and eight rejections. Keep the 35 fixture files separate from the speed workload.

The old `8764fcb` reference differs on 1,106 workload outcomes. Of these, 1,104 carry obsolete nested lists. The other two cover logical precedence and invalid TRIM syntax. On generated variants, 1,165 differences involve nested lists and 455 involve precedence, TRIM or incomplete CREATE TABLE tails. Use these counts to audit the transition, then derive expectations from the refreshed reference.

## Progress log

- Step 1a done: `npm run build:mysql:peggy` (rollup.mysql-peggy.config.js, `NODE_SQL_PARSER_PEGGY_ONLY=1` in rollup.config.js, `bench/peggy-build-check.mjs`). Output in ignored `bench-results/peggy-build/`; 39 modules, no fast-parser markers.
- Step 1b done: `bench/peggy-vs-release.mjs` reproduces the starting comparison. Workload 25,610 / variants 115,990 / fixtures 3,596 / edge 10 astify differences: 0. Full `parse()` on workload and fixtures: 0. Runtime 76 s. Negative control still to do.

- Step 1c done: two correctness gaps found against MySQL 8.4 and fixed in Peggy and the fast path, with tests in `test/types/mysql/mixed-union-character.spec.ts` (run on both builds via `NODE_SQL_PARSER_BUILD`) plus `select.sql` / `create.sql` fixtures.
  - `CREATE TABLE t (c CHARACTER /* varying */)` threw on both builds; MySQL accepts it as `CHAR`. Fixed with MySQL-local rules that read the VARYING token.
  - `(SELECT 2) UNION ALL SELECT 1 [ORDER BY 1] LIMIT 1`: trailing clauses now go to head `_orderby`/`_limit`, as DynamoSQL's union reader expects. This adds one workload difference versus the old reference (`memory_union.sql#59`), which is the intended union change.
  - After both fixes, `peggy-vs-release` still shows 0 differences.

- Step 2a done: `bench/reference.mjs` (`reference:preview|write|verify`, `verify --grammar`, `--dir`) wrote tracked `bench/reference/{mysql.mjs,oracle.jsonl.gz,identity.json}` from the Peggy-only build. Totals: 25,610 cases, 25,602 ok, 8 rejections, 23,198 distinct SQL. Bundle sha256 `f54f24ee…`, oracle gzip `5743dabb…`, body `043fd369…`. A second write left all three files byte-identical. `bench/baseline/` is untouched as the speed control. Old-to-new review against 8764fcb: 1,107 changed IDs, of which nested-list 1,104, precedence 1, TRIM 1, union placement 1, other 0. No ID disappeared and order is unchanged. Fixture manifest gained 7 entries for the new fixtures (identity `9a1afde6…`).
- Negative controls: `peggy-vs-release` exits 1 on a confirmed AST mutation (23,479 differences). `verify` fails on a changed oracle line, a changed identity hash and reordered IDs. A restored nested `tableList` initially passed plain verify, so a nested-list scan is being added to it.

- Step 2b done: approval machinery removed. Deleted `bench/approved-corrections.json`, `bench/checked-corrections.mts` and the approval writers and selftests in `difftest/`. `bench/mysql.mjs`, `bench/gates.mjs` and `bench/investigation/task15-semantics.mjs` now compare raw against `bench/reference/` through the shared `bench/compare.mjs` (`readReference`, `compareOutcomeLines`, `nestedListOffenders`). `--compare`: 25,610 IDs identical in 3 s. Edge cases: 10 pass. `node bench/gates.mjs` (compare, semantics, edge in parallel): pass in 107 s, with `semantics` (115,990 variants) as the bottleneck. A mutated candidate fails `--compare` (6,304 IDs) and gates (exit 1). The timing worker accepts the new totals with no flags. The old speed control in `bench/baseline/` is timed against its own totals (25,603 ok / 7 error). New `difftest/corrections.mts` (29 hand-written checks, runs on both builds) and `difftest/compare-selftest.mts` (9 checks). Leftover to retire later: `difftest/nested-projection.mts`, which about 100 `difftest/b*.mts` files import.

- Step 3 in progress: `bench/verify.mjs` (`npm run verify:mysql`) builds release and Peggy-only once, then runs the stages with mocha and the timing smoke check alone in an exclusive phase. First full run: every stage passed except mocha, which hit a 100 ms trino test timeout under CPU contention; wall time 173 s. This machine has 2 CPUs (pool of 1). The fixture total is now 3,603 (3,596 plus the 7 fixtures added for the union and CHARACTER fixes). `bench/corpus-check.mjs` crashes on `ts.ScriptTarget` and is under diagnosis. `test:mysql:quick` takes about 15.1 s (the original measured 14.9 to 15.0 s on re-measurement, not 12.2 s), now with more checks.

## Acceptance

- [x] An isolated Peggy-only build excludes fast modules. Independent regression tests cover the reviewed corrections on both builds. Every old-to-new difference has an explanation. No input disappeared.
- [x] A deliberate refresh produces reproducible artifacts. Repeating it from the same source yields no tracked diff. Ordinary commands never rewrite tracked expectations. A stale hash, missing or reordered ID, changed AST, changed rejection or restored nested list fails verification.
- [x] Direct comparisons pass on all four populations with zero raw differences. Guard checks and public metadata checks pass. No approval file, projection, or special correction flag is required. The timing worker accepts the new totals by default.
- [x] The quick command catches a deliberate regression and supports a focused rerun. The final command passes on one identified release without duplicate sweeps. Show elapsed times and what was removed from the routine path.
- [x] The only tracked changes are intended package changes. Document any unresolved correctness questions and skipped checks. Keep detailed logs and scratch outputs under ignored `bench-results/`.

## Handoff

Replace the blanks with measured results. Record the source revision, reference and release hashes, exact commands, coverage of each check and any failures. Use wall time for verification. The 9.2 s starting quick run on Node 24.24.0 is illustrative. Measure before and after locally.

| Check | Command | Elapsed | Result |
| --- | --- | ---: | --- |
| Original quick | `npm run test:mysql:quick` (at 8d70f93) | 12.2 s first run, 14.9 to 15.0 s on re-measure | pass |
| New quick, warm | `npm run test:mysql:quick` | 3.7 s (3 runs: 3.72, 3.73, 3.73) | pass |
| New quick, after rebuild | same, after touching `src/` | 8.0 s (3 runs) | pass, `build: rebuilt` |
| Focused rerun | `node --import tsx difftest/corrections.mts` | 0.27 s | 36 checks pass |
| Final verification | `npm run verify:mysql` | 204.7 s wall | ALL PASS, run twice earlier at 203 to 204 s |

Source revision: `8d70f93` plus the working-tree changes (nothing committed). Release bundle sha256 `0ebffe6b…796fa`. Reference bundle and Peggy-only bundle sha256 `f54f24ee…0bc35` (equal). Oracle gzip `5743dabb…`, workload identity `bd3d81f3…`, fixture identity `9a1afde6…`. Counts: workload 25,610 (25,602 ok, 8 rejections, 23,198 distinct SQL), variants 115,990, fixtures 3,603, edge 10. Raw differences on all four populations: 0.

Removed from the routine path: the approval file, writers and `--checked` modes; nested-list projections; the duplicate workload and variants sweeps in `peggy-vs-release` (it now runs `--only fixtures,edge,parse` in verify); repeated builds; the `b84` sweep (verify only); one process launch per quick check; and the rebuild when `build/` is fresh. Logs go under ignored `bench-results/`.

## Unresolved and skipped

- `verify:mysql` takes about 205 s on this 2-CPU machine, above the 150 s goal. The `gates` semantics sweep (about 106 s) is single-process, and sharding has no effect on 2 CPUs. It may meet the goal on a machine with more cores, but that is untested.
- `bench/corpus-check.mjs` crashes on `ts.ScriptTarget` at HEAD (TypeScript 7 has no compiler API export). It is left out of verify. `difftest/corpus-guards.mts` covers the guards.
- `difftest/nested-projection.mts` (imported by about 100 `difftest/b*.mts`) and the TRIM and CTAS classifiers (imported by six difftests) remain for a later round.
- Negative controls: the `ctas-tail` classification rule matched no real case, so it is untested on real data.
- Mixed UNION: the head `_orderby`/`_limit` placement was checked against DynamoSQL's reader by reading `union.ts` only. No DynamoSQL tests were run, by package rule.
- `BENCH_TODO.md` still mentions removing `bench/approved-corrections.json` (now done).
- `bench/peggy-vs-release.mjs` takes about 76 s when run in full with no arguments.

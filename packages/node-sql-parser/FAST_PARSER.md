# MySQL guard audit and verification

Run from `packages/node-sql-parser` with Node 24 and the package lockfile. Use `npm ci` on a fresh checkout. See the [work order](BENCH_TODO.md) and [starting evidence](BENCH_TODO_STATUS.md). Keep local logs and large reports in ignored `bench-results/`.

## Reproduce the audit

1. Build with `npm run build:mysql` and regenerate with `npm run generate:guards:mysql`. The [generated guards](test/types/mysql/types.guard.ts) come from [types/mysql.d.ts](types/mysql.d.ts). Edit the declarations and regenerate.
2. Visit the final `inputs` arrays of b1 through b24 in numeric order with default seeds. Include fixed, generated and corpus-derived inputs. Deduplicate exact SQL strings across suites for this audit only. Preserve whitespace, case and terminators. Do not deduplicate the differential or state-reuse tests.
3. Create one release parser and call `parser.astify(sql, { database: 'MySQL' })` for each input. Count rejected inputs separately. Fail on unexpected exceptions. Apply `isAST` to each statement via [eachAst](difftest/guard-util.mts). Count a SQL string once if any statement fails. Compare each miss directly with the Peggy-only build and inspect the smallest example.
4. For regression cases check `parse().ast`, `isTableColumnAst`, relevant statement guards and negative mutations. Exercise both builds. Preserve top-level lists and prevent nested lists from returning. Reuse the audit inputs in the exhaustive tests without creating another saved corpus.

| Starting SQL | Inspect |
| --- | --- |
| `SELECT ALL 1`, `SELECT DISTINCTROW 1` | Select modifiers and their meaning to consumers |
| `DELETE FROM t WHERE a`, `UPDATE t SET a=1 WHERE a` | Column references as predicates |
| ``SELECT `x`.a FROM t x``, `` CREATE DATABASE `db 1` `` | Quoted qualifier and schema shapes |
| `SELECT 1 FROM t LIMIT ?` | Parameter markers in prepared statements |
| `begin work` and `BEGIN WORK` | Keyword casing and equivalent semantics |
| `SET = 1`, `DELETE FROM t WHERE a=1,b=2` | Investigate acceptance before expanding any type |

## Reproduce the verification failures

- In a fresh checkout with no build or prior reports, run `npm run verify:mysql` first. At the starting revision, stop once the race is reproduced. [verify.mjs](bench/verify.mjs) can start refresh and propagation before the release exists. [difftests.mjs](bench/difftests.mjs) requires a candidate even for self-tests. Require it only where used and order real consumers after the build.
- After building, run `node bench/difftests.mjs --only update-join,collate,union-subquery,dml-subquery,windows-functions`. These depend on local `fallback-classes/classes.json` and, in some cases, batch 5–7 route reports. Current routing may differ from the historical targets. Keep the original SQL and routing assertions independently of local files.
- Pass a disposable module that throws on import via `--candidate` to `--only nested-lists`. It currently passes. Check static imports, instrumented copies and corpus guards under `VERIFY_CANDIDATE_BUILD`. Verify a real migrated failure propagates through the top-level command and its focused rerun.
- In a disposable copy, remove only the installed fixture manifest and repeat the [refresh test](difftest/reference-refresh.mts) with its DISTINCT mutation. The partial installation must block writes. Separately substitute the hybrid release for the staged `mysql.mjs` while leaving CommonJS intact. Preview and write must detect it. Check ESM bytes and matching source map at the point of use.

For a reviewed grammar change, run `npm run build:mysql:peggy` and `npm run reference:preview`. Review the complete ID and fixture diff with independent tests. Use `npm run reference:write -- --accept-changes` only for reviewed changes, then `npm run reference:verify -- --grammar`. Type-only edits should leave the reference untouched.

## Verification levels

Three levels, all run by `bench/verify.mjs --level quick|standard|exhaustive`. `--plan --level <name>` prints the stage graph for a level. `--release <build.mjs>` replaces the candidate in every stage that reads one.

| Level | Command | Stages | Coverage |
| --- | --- | --- | --- |
| Quick | `npm run test:mysql:quick` | 1 (`quick`) | Freshness check (`bench/ensure-build.mjs` rebuilds if `src/`, `pegjs/`, or build config is newer), then `difftest/quick.mts`: reference `--quick`, corrections, compare selftest, astify metadata, Peggy recover, nested lists, fast hits, and `quick-guard-cases.mts` (13 accepted SQL statements checked with `isAST`, 4 rejected statements). |
| Standard | `npm run verify:mysql` | 19 | Release and Peggy-only builds once, lint, `typecheck:src`, mocha, `test:types:mysql`, `test:types:mysql:both-builds`, reference grammar check with the Peggy hash, workload compare (25,610 calls), edge cases, Peggy-vs-release fixtures/edge/parse, guard cases, guard audit (b1..b24, 46 s measured), guard audit selftest, corrections on release and Peggy, compare selftest, focused regressions (update-join, collate, union-subquery, dml-subquery, windows-functions, nested-lists, fast-hits, set-and-types), candidate control. |
| Exhaustive | `npm run verify:mysql:exhaustive` | 30 | Standard stages once (not rerun), with the guard audit also run with `--peggy`. Adds the 115,990-variant semantics sweep, difftest groups a and b in full, difftest refresh, route report, fixture routes, corpus guards, reference quick selftest, verify propagation, corpus check, and timing smoke (exclusive). |

Not in standard: the semantics sweep, difftest groups a and b, difftest refresh, route and fixture reports, corpus checks, and timing smoke. Those run only at exhaustive.

### Measured times

Quick, `npm run test:mysql:quick` on 2 CPUs (Node 24.22.1):

| Run | Wall | Quick checks total |
| --- | --- | --- |
| First run after the session started | 5.59 s | 979 ms |
| Warm 1 | 1.29 s | 967 ms |
| Warm 2 | 1.31 s | 972 ms |
| After `touch src/mysql-fast.ts` (rebuild) | 5.53 s | 978 ms |

Standard, `npm run verify:mysql` (one run, 161.1 s wall, pool 1, all stages PASS). Per-stage seconds: build-release 4.2, build-peggy 3.8, lint 2.1, typecheck 0.3, mocha 10.0 (exclusive), types 33.4, both-builds 1.5, reference 2.8, workload-compare 2.9, edge-candidate 0.7, peggy-vs-release 20.4, guard-cases 0.3, guard-audit 46.0, guard-audit-selftest 0.8, corrections-release 0.3, corrections-peggy 0.3, compare-selftest 0.1, regressions 5.0, candidate-control 26.4. Standard is above the 60 s goal. The largest costs are the types stage (33 s) and the guard audit (46 s), and the brief forbids cutting assertions to reach the goal.

Exhaustive, run once at handoff (2 CPUs, pool size 1, Node 24.22.1).

- Wall time 908.6 s, log directory `bench-results/verify-2026-12-20T04-27-08-657Z`. Largest stages: difftest-b 281.7 s, difftest-a 197.6 s, difftest-refresh 133.0 s, semantics 109.6 s, guard-audit 45.8 s.
- 29 of 30 stages passed. `difftest-b` failed on b81: a must-decline control expected `CHANGE column1 y INT AFTER column1` to be rejected, but Peggy rejected it only because of the `column1` lexing bug fixed in this branch. After updating that control, b81 passes and `node bench/difftests.mjs --group b` passes 72 of 72 (285.1 s). The full exhaustive command was not rerun after that edit, which changed only `difftest/b81.mts`.

Known open items: MySQL 8.4 accepts `PREPARE s1 FROM 'SELECT 1 FROM t LIMIT ?'`, and the release parser rejects it. This is a grammar gap, so it is not covered by the guard cases.

During edits use a focused rerun. Run exhaustive once at handoff. Do not omit assertions to hit a timing goal.

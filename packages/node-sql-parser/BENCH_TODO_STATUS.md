# BENCH_TODO.md execution status

Plan: `BENCH_TODO.md`. Haiku subagents did the significant work. The main agent reviewed each result, re-dispatched on mistakes and checked the final gate files itself.

**Current state (2026-12-15): stopped at the user's request after step 4l with all gates green. The 10x target is not met: the measured speedup is 2.19x.** See `FAST_PARSER.md` for how to test the fast parser.

## Goals and decisions (from the user)

- Only two goals count: output identical to the original parser, and faster. Frozen dependency and lockfile identity are not tracked.
- New code is TypeScript. TypeScript tooling (esbuild via rollup, tsx, TypeScript 7.0.2) is a package devDependency.
- `types/mysql.d.ts` is a gating shape check. A fast-path result that violates it is wrong, or the type is wrong. Cases where Peggy's own output violates it are logged as types issues in `difftest/types-issues.json`.
- Stop after B2b, update this file and report.
- Everything must work from this one git checkout. The work was first done in a separate copy (`dynamosql-cand`). The original bundle and oracle live under `bench/baseline/`, and all outside paths were removed.

## How to run

Everything runs from one checkout of this package. Nothing outside the clone is read.

```bash
cd packages/node-sql-parser
npm ci
npm run build            # lint, typecheck, typegen, rollup: writes build/mysql.mjs (the candidate)
npm run test:only        # mocha unit tests
npm run test:types:mysql # generates the type guard, then the type tests
npm run difftest         # slice1, b1, b2 differentials; fails on any mismatch
npm run bench:gates      # compare, semantics, edge cases; writes bench-results/run-<timestamp>/
npm run bench:time       # paired timing, 5 pairs; run on a quiet machine
```

- Baseline: `bench/baseline/mysql.mjs` is tracked in the repo. Its SHA-256 is in `bench/baseline/identity.json`, and every driver run checks it. Its oracle is committed as `bench/baseline/oracle-baseline.jsonl.gz` (recorded oracle, header build path omitted from the body hash). `bench-results/oracle-baseline.jsonl` and its meta file are materialized from that gzip when missing, and checked against the recorded gzip, body and manifest identities.
- Manifest: `bench/manifest.identity.json` is tracked in the repo. `bench-results/manifest.json` is regenerated with `node bench/manifest.mjs generate` when missing and must match the identity.
- Candidate: `build/mysql.mjs` by default. `--candidate-build <mjs>` overrides it for `node bench/mysql.mjs --compare`, `--edge-cases` and `bench:time`.
- Fast path: `src/mysql-fast.ts` (`wrapMysql`, `tryFast`, `UNSUPPORTED`) and `src/mysql-fast/`: `scanner.ts`, `tokens.ts`, `context.ts` (per-call `ParseContext`), `ast.ts`, `constants.ts`, `expressions.ts`, `functions.ts`, `select.ts`, `number.ts`, `reserved-words.ts`, with `parser.ts` as the public re-export. `FAST_PARSER.md` describes each file. Wired into `src/parser.all.js` and the rollup MySQL virtual module. `tsconfig.src.json` (strict) is checked by `npm run build`.
- Difftests: `difftest/` (`slice1.mts`, `b1.mts`, `b2.mts`, `reasons.mts`, `time-handled.mts`, `types-issue.mts`, `regressions/`). Paths come from the package root. The candidate fast path is bundled on the fly by `difftest/build-candidate.mts` into the OS temp directory.

## Steps

| # | Step | Status | Notes |
|---|------|--------|-------|
| 1a | Verify frozen identities | done | All four hashes match. |
| 1b | Candidate checkout, rebuild reproduces baseline | done | Rebuilt hash matched `10816231…4729` before any change. |
| 2 | Always-fallback wrapper | done | Compare 0 diffs, semantics 115,990/115,990, edge cases pass. |
| 3 | Scanner and expression slice (SELECT without FROM) | done | 1,145 calls handled, 37x on handled work. |
| TS | Convert fast path and tools to TypeScript | done | Gates unchanged. Shape guard added. |
| B1 | Quoted forms, backticks, column refs, qualified names, `*` | done | No new corpus calls handled on its own. |
| B2a | Lazy scanner, allocation-free decline | done | Driver: always-fallback build 0.996x vs baseline, so miss overhead is about 0.4%. |
| B2b | SELECT with FROM, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, aggregates, CASE, IF/IFNULL/COALESCE/NULLIF, narrow CAST | done | Final results below. |
| 4a | SELECT DISTINCT/ALL/DISTINCTROW, DROP TABLE | done | Handled 6,760 of 25,610 (was 4,433). All gates green; new `difftest/b3.mts`, `src/mysql-fast/ddl.ts`. Timing not yet rerun. |
| 4b | INSERT ... VALUES | done | Handled 8,416 of 25,610. All gates green; `src/mysql-fast/insert.ts`, `difftest/b4.mts`. Declines SET/SELECT forms, ON DUPLICATE, column refs in VALUES, prefixes outside the d.ts union. Timing not yet rerun. |
| 4c | JOIN (INNER/LEFT/RIGHT/CROSS, ON, USING), table aliases | done | Handled 8,619 of 25,610. All gates green; `difftest/b5.mts`. Derived tables not done. Timing not yet rerun. |
| 4d | Derived tables (narrow: sole FROM item, aliased, plain inner select) | done | Handled 8,711 of 25,610. All gates green; `difftest/b6.mts`. All other derived-table shapes decline because Peggy's wrapper tableList/columnList depend on shared parse state. |
| T1 | Paired timing after 4a-4d | done | Driver, 5 pairs: baseline 6,047.7 ms/pass, candidate 4,008.1 ms/pass. Ratios 1.452, 1.507, 1.508, 1.375, 1.554; median 1.51x (was 1.26x). 10x not met. Baseline spread 12.8% (one fast baseline sample, 5,447 ms, in pair 4). Result: `bench-results/timing-2026-12-15T06-38-27-652Z.json`. |
| 4e | CREATE [TEMPORARY] TABLE [IF NOT EXISTS] ... [AS] SELECT | done | Handled 9,222 of 25,610. All gates green; `src/mysql-fast/create.ts`, `difftest/b7.mts`. Correction: the 1,242 `create-select (` declines were mostly column-definition forms, not parenthesized selects. |
| 4f | Parenthesized CTAS select (single SELECT) | done | Verified by b7 only. The corpus has just 4 such calls and all are UNIONs, so handled stays 9,222. All gates green. |
| 4g | CREATE TABLE column definitions (narrow type/option set) | done | Handled 10,027 of 25,610. All gates green (semantics 115,990/115,990); `src/mysql-fast/create-table.ts`, `difftest/b8.mts`. Declines KEY/INDEX/CHECK/REFERENCES/CHARACTER SET and unlisted types. |
| 4h | SHOW [FULL] COLUMNS/FIELDS FROM ... | done | Handled 11,261 of 25,610 (25,610 minus 14,349 declined). All gates green (semantics 115,990/115,990); `src/mysql-fast/show.ts`, `difftest/b9.mts`. Declined baseline time 3,406 ms. |
| 4i | UPDATE, DELETE | done | Handled 11,902 of 25,610. All gates green; `update.ts`, `delete.ts`, `difftest/b10.mts`, `b11.mts`. |
| T2 | Paired timing after 4i | done | Driver, 5 pairs: baseline 6,066.5 ms/pass, candidate 3,576 ms/pass; ratios 1.71, 1.708, 1.516, 1.707, 1.69; median 1.70x. 10x not met. Result: `bench-results/timing-2026-12-15T08-08-33-569Z.json`. |
| 4j | Derived table as JOIN operand (plain SELECT and CTAS) | done | Handled 12,237 of 25,610. All gates green; `difftest/b12.mts`. Declines a second derived operand, a join after it, USING, comma lists, column alias lists, and a parenthesized CTAS body that contains a derived item (its tableList order differs; saved as `difftest/regressions/b12-001.json`). |
| 4k | Ordinary functions: COERCIBILITY, COLLATION, CONCAT_WS, FROM_UNIXTIME, HEX, JSON_ARRAY, JSON_EXTRACT, LEFT, MOD, REPEAT, SIGN, SUBSTRING, SUBSTRING_INDEX | done | Handled 12,922 of 25,610. All gates green; `difftest/b13.mts`. |
| 4l | CAST targets (DOUBLE, DECIMAL(p[,s]), CHAR(n)), double-quoted string literals | done | Handled 14,866 of 25,610 (25,610 minus 10,744 declined). All gates green; `difftest/b14.mts`, `b15.mts`. An earlier b15 hang was a generator bug (3,000 distinct inputs requested from a space of 2,132), not a fast-path loop. |
| 4m | JSON_VALUE, CAST TIME, derived-table shapes, INTERVAL, UNIQUE/DATABASE CREATE kinds, window OVER, UNION, remaining statements | not started | Stopped by user. Declined baseline time 2,745 ms. | Required for 10x. Declined baseline time about 3,200 ms. |
| Done | 10x on full corpus | not met | 1.26x. |

## Final results (build `fc18ad23ad8a011026bfd925812444f9d2e7ae8085e44ac5a2dd9911f75467d7`)

Run dir: `bench-results/candidate-GtnsRgqi` (local, gitignored). The main agent re-checked compare, semantics, edge cases and timing from these files. This build was produced in the original candidate copy.

After the self-contained benchmark change and the module split, the main agent reran build, `test:only`, `test:types:mysql`, `difftest` and `bench:gates` in this checkout. All results matched the table below. Timing was not rerun after the module split. The module split was checked only with a same-process A/B on the handled inputs (new/old 0.992).

| Gate | Result |
|---|---|
| `npm run build` (lint, tsc, rollup) | pass |
| `npm run test:only` | 1,756 passing, 1 pending |
| `npm run test:types:mysql` | pass |
| Oracle compare | passed: 25,610/25,610 identical IDs, 0 differing paths, 0 outcome changes, 25,603 ok and 7 errors |
| Semantics (task 15) | 115,990/115,990 identical, 0 error-field differences |
| Edge cases | both bundles: 10 cases, expectMismatches 0, reusedVsFreshDiffering 0, sharedState passed, 0 outcome differences |
| Differential slice1 | 2,371 handled, 0 mismatches, 0 guard violations |
| Differential b1 | 4,077 inputs, 579 handled, 0 failures, 0 guard violations |
| Differential b2 | 7,867 inputs, 2,604 handled, 0 failures, 0 guard violations |
| Types issues (Peggy output fails guard) | slice1 5, b1 225, b2 22; all backtick table/db qualifier objects |

Coverage and speed:

- Handled: 4,433 of 25,610 corpus calls (17.3%), 16.6% of baseline time.
- Handled work: 26.9x faster (in-process, range 26.8 to 27.9).
- Driver, 5 fresh paired workers: baseline 6,032 ms/pass (5,992.7 to 6,070.8), candidate 4,775.2 ms/pass (4,712.9 to 5,274). Paired ratios 1.26, 1.28, 1.265, 1.151, 1.265. Median 1.26x, 5,363 calls/s vs 4,246. `target.met` false. Load average about 1.4 on 2 CPUs. Frozen reference: 6,104.1 ms.
- The gain is above the self-run noise floor (0.877 to 1.130) in 4 of 5 pairs.

Remaining misses by baseline time:

| Reason | Share |
|---|---|
| Non-SELECT statements (CTAS, INSERT, DROP, SHOW, UPDATE, DELETE, other DDL) | 50.5% |
| COLLATION function | 2.8% |
| DISTINCT | 2.0% |
| Derived table `(` in FROM | 2.0% |
| JOIN / LEFT / RIGHT | 4.4% |
| CAST to DOUBLE | 0.8% |
| JSON_EXTRACT, HEX | 1.4% |

Declined on purpose: non-exact WITH ROLLUP, GROUP_CONCAT, window OVER, COUNT with several args, CAST with length/scale, CHARACTER SET or ARRAY, CAST types other than CHAR/SIGNED/UNSIGNED/DECIMAL/DATE/DATETIME, SELECT option words (SQL_*, HIGH_PRIORITY, STRAIGHT_JOIN), joins, subqueries, set operations, CTEs.

## What 10x would take

At 27x on handled work, the plan's model `r + (1-r)/s` allows about 6.6% of baseline time on Peggy. Today 83.4% stays there. Next work, by size: CTAS and INSERT reusing the SELECT and expression parser, joins and derived tables, then DROP/SHOW/UPDATE/DELETE and other CREATE TABLE forms, then DISTINCT, COLLATION and wider CAST.

## Lessons

- The in-process harness that loads both bundles is valid only for handled-vs-Peggy ratios. Its fallback overhead readings (+4.9%, +6.4%) were artifacts. Use the driver for whole-pass and miss-cost numbers.
- Test suites caught one real fast-path regression the differentials missed (dropped `SQL_NO_CACHE`/`SQL_BUFFER_RESULT`). Keep running them every increment.
- Haiku agents stopped to ask on long checklists. Small, fully specified increments with explicit "do not ask" instructions worked better.

## Latest results (2026-12-15, after step 4l)

All changes are uncommitted in the working tree.

| Gate | Result |
|---|---|
| `npm run build` | exit 0 |
| `npm run test:only` | 1,756 passing, 1 pending |
| `npm run test:types:mysql` | exit 0 |
| `npm run difftest` | exit 0, 0 failing inputs in all 15 scripts, corpus handled line 2,575 |
| `npm run bench:gates` | passed: 0 differing IDs, 25,603 ok and 7 errors, semantics 115,990/115,990, edge cases clean (run `bench-results/run-2026-12-15T15-25-42-905Z`) |
| `npm run bench:time` | baseline 6,060 ms/pass, candidate 2,772.5 ms/pass. Paired ratios 2.257, 2.286, 2.204, 2.176, 2.147. Median 2.19x. 9,237 calls/s vs 4,226. 0 of 10 processes drifted. `target.met` false (`bench-results/timing-2026-12-15T15-32-32-075Z.json`). Load average was 1.33 at start, above the 0.5-per-CPU idle threshold, so treat the figure as slightly noisy. |

Coverage: 14,866 of 25,610 corpus calls handled (58.0%). Declined work is 2,745 ms per pass of baseline time. For 10x the candidate must take about 606 ms per pass, so the declined work alone is 4.5 times that budget even if the handled calls were free.

Largest remaining declines by baseline time: other statements (946 calls, 4.3%), derived-table shapes (`derived-not-select` 124, `derived-nested` 170, together 6.1%), `CAST ... AS TIME` (382 calls, 3.3%), `unexpected-end` (277), `INTERVAL` (222), CTAS/CREATE kinds (UNIQUE 347, DATABASE), window `OVER` (79), UNION.

Speed history: 1.26x (SELECT only) -> 1.51x (after DISTINCT, DROP, INSERT, JOIN, derived table, CTAS) -> 1.70x (after column definitions, SHOW, UPDATE, DELETE) -> 2.19x (after join-operand derived tables, ordinary functions, CAST, double-quoted strings).

## Lessons (added)

- Sub-agents must wrap long commands with the tool's timeout parameter, never a shell `timeout` in milliseconds (`timeout 600000` is 6.9 days). One run hung for about 6 hours that way.
- Differential generators must not request more distinct inputs than their space holds.
- Agents sometimes stop after classifying or after one increment and ask to continue. Say "implement, do not stop" in the prompt.
- Two agent-reported figures were wrong and caught by review: the "1,242 parenthesized CTAS selects" (mostly column definitions) and a deleted `wrapMysql` header line.

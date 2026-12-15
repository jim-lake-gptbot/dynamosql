# BENCH_TODO.md execution status

Plan: `BENCH_TODO.md`. Haiku subagents did the significant work. The main agent reviewed each result, re-dispatched on mistakes and checked the final gate files itself.

**Current state (2026-12-15): stopped at the user's request after B2b with all gates green. The 10x target is not met: the measured speedup is 1.26x.** All work is committed on branch `fast-parser` (not pushed). See `FAST_PARSER.md` for how to test the fast parser.

## Goals and decisions (from the user)

- Only two goals count: output identical to the original parser, and faster. Frozen dependency and lockfile identity are not tracked.
- New code is TypeScript. TypeScript tooling (esbuild via rollup, tsx, TypeScript 7.0.2) is a package devDependency.
- `types/mysql.d.ts` is a gating shape check. A fast-path result that violates it is wrong, or the type is wrong. Cases where Peggy's own output violates it are logged as types issues in `difftest/types-issues.json`.
- Stop after B2b, update this file and report.
- Everything must work from this one git checkout. The work was first done in a separate copy (`dynamosql-cand`). It was moved onto the `fast-parser` branch, the original bundle and oracle were committed under `bench/baseline/`, and all outside paths were removed.

## Commits on `fast-parser`

| Commit | Content |
|---|---|
| `d8b00c7` | Benchmark harness (`bench/`), `bench:mysql` script, BENCH plan, report, TODO and status docs |
| `2df0513` | TypeScript fast path, rollup and `parser.all.js` wiring, strict `tsc` check, TypeScript 7, `difftest/` |
| `3ea4ce5` | Self-contained benchmark: committed baseline bundle and gzipped oracle, repo-relative paths, `difftest`, `bench:gates` and `bench:time` scripts |
| `42d0657` | `parser.ts` split into modules (no behavior change, same-process A/B timing 0.992), `FAST_PARSER.md` |

## How to run

Everything runs from one checkout of this package. Nothing outside the clone is read.

```bash
git clone <repo> && cd <repo>/packages/node-sql-parser
npm ci
npm run build            # lint, typecheck, typegen, rollup: writes build/mysql.mjs (the candidate)
npm run test:only        # mocha unit tests
npm run test:types:mysql # generates the type guard, then the type tests
npm run difftest         # slice1, b1, b2 differentials; fails on any mismatch
npm run bench:gates      # compare, semantics, edge cases; writes bench-results/run-<timestamp>/
npm run bench:time       # paired timing, 5 pairs; run on a quiet machine
```

- Baseline: `bench/baseline/mysql.mjs` is committed. Its SHA-256 is in `bench/baseline/identity.json`, and every driver run checks it. Its oracle is committed as `bench/baseline/oracle-baseline.jsonl.gz` (recorded oracle, header build path omitted from the body hash). `bench-results/oracle-baseline.jsonl` and its meta file are materialized from that gzip when missing, and checked against the recorded gzip, body and manifest identities.
- Manifest: `bench/manifest.identity.json` is committed. `bench-results/manifest.json` is regenerated with `node bench/manifest.mjs generate` when missing and must match the identity.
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
| 4c | CTAS, joins, derived tables, UPDATE/DELETE, SHOW, other DDL, COLLATION | in progress | Required for 10x. |
| Done | 10x on full corpus | not met | 1.26x. |

## Final results (build `fc18ad23ad8a011026bfd925812444f9d2e7ae8085e44ac5a2dd9911f75467d7`)

Run dir: `bench-results/candidate-GtnsRgqi` (local, gitignored). The main agent re-checked compare, semantics, edge cases and timing from these files. This build is the code of commit `2df0513`, produced in the original candidate copy.

After commits `3ea4ce5` and `42d0657` the main agent reran build, `test:only`, `test:types:mysql`, `difftest` and `bench:gates` in this checkout. All results matched the table below. Timing was not rerun on the committed tree. The module split was checked only with a same-process A/B on the handled inputs (new/old 0.992).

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

# MySQL fast parser progress

**Resume with [4w in the implementation plan](BENCH_TODO.md).** The most recent recorded milestone is T7 at `a6c1e1e` on 2026-12-15. The 10× goal remains open. Use the [test guide](FAST_PARSER.md) from one checkout.

## T7 results

| Measurement | Result |
| --- | --- |
| Baseline and candidate | 6,051.0 and 1,433.0 ms/pass |
| Driver score, ratio of medians | 4.22× |
| Median of five paired ratios | 4.24× (4.159–4.298×) |
| Fast path | 21,368 of 25,610 calls (83.4%), covering 79.1% of baseline time |
| Handled speedup | 26.2× |
| Fallback | 4,242 calls, estimated at 1,220 ms/pass on Peggy |
| Target at this baseline | 605.1 ms/pass, a further 827.9 ms to remove |
| Recorded checks | 0 differing corpus IDs, 115,990 matching variants, unit tests, type tests, differentials and edge cases passed |

The recorded checks missed the keyword, literal, transaction and SET discrepancies listed in [4w](BENCH_TODO.md). The timing driver also fails on a fresh checkout when the unpacked oracle has null counts. Reproduce both issues before expanding coverage.

## Next milestones

| Step | Work | Status |
| --- | --- | --- |
| 4w | Repair clean-checkout timing and add regression tests for Peggy compatibility | Open |
| 4x | Group first declines by production, then tackle generic functions and double-quoted LIKE | Open |
| 4y | Expand recursive queries and other high-cost grammar based on fresh measurements | Open |
| 4z | Measure client SQL separately, including comments, placeholders and terminators | Open |

## Remaining work by first decline

A separate Node 24 x86-64 review of T7 grouped all 4,242 declines by reason. Shares estimate the fraction of **fallback time** using the median of seven baseline timings per occurrence. One statement can have more than one unsupported feature, so these estimates rank investigations and can overstate the savings from fixing one rule.

| First reason | Calls | Fallback time |
| --- | ---: | ---: |
| `function` | 1,481 | 34.9% |
| `reserved-word` | 301 | 9.8% |
| `table-ref` | 218 | 7.9% |
| `like-operand` | 264 | 6.3% |
| `trailing-token` | 312 | 5.8% |
| `column-type` | 243 | 4.6% |
| `unexpected-end` | 136 | 3.6% |
| `window` | 87 | 2.9% |
| Other reasons | 1,200 | 24.2% |

## Milestone history through T7

Build paths and timings below describe the original runs. Older checkout instructions and measurements apply only to their own milestones.

| # | Step | Status | Notes |
|---|------|--------|-------|
| 1a | Verify frozen identities | done | All four hashes match. |
| 1b | Candidate checkout, rebuild reproduces baseline | done | Rebuilt hash matched `10816231…4729` before any change. |
| 2 | Always-fallback wrapper | done | Compare 0 diffs, semantics 115,990/115,990, edge cases pass. |
| 3 | Scanner and expression slice (SELECT without FROM) | done | 1,145 calls handled, 37x on handled work. |
| TS | Convert fast path and tools to TypeScript | done | Gates unchanged. Shape guard added. |
| B1 | Quoted forms, backticks, column refs, qualified names, `*` | done | No new corpus calls handled on its own. |
| B2a | Lazy scanner, allocation-free decline | done | Driver: always-fallback build 0.996x vs baseline, so miss overhead is about 0.4%. |
| B2b | SELECT with FROM, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, aggregates, CASE, IF/IFNULL/COALESCE/NULLIF, narrow CAST | done | 4,433 handled. The five-pair run reached 1.26×. |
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
| 4m | CAST AS TIME | done | Handled 15,189 of 25,610. All gates green (0 differing IDs, semantics 115,990/115,990); `src/mysql-fast/functions.ts`, `constants.ts`, `difftest/b16.mts`. Declines other TIME forms (TIME(1,2), TIME(), ARRAY, charsets). |
| 4n | INTERVAL (+/- right operand, DATE_ADD/DATE_SUB/ADDDATE/SUBDATE) | done | Handled 15,549 of 25,610. All gates green; `src/mysql-fast/expressions.ts`, `functions.ts`, `difftest/b17.mts`. |
| 4o | USE, SET, START TRANSACTION/BEGIN/COMMIT/ROLLBACK | done | Handled 16,159 of 25,610. All gates green; `src/mysql-fast/misc.ts`, `src/mysql-fast.ts`, `src/mysql-fast/parser.ts`, `difftest/b18.mts`, `package.json`. |
| 4p | @ and @@ variables | done | Handled 16,413 of 25,610. All gates green; `src/mysql-fast/scanner.ts`, `src/mysql-fast/expressions.ts`, `src/mysql-fast/misc.ts`, `src/mysql-fast/ast.ts`, `src/mysql-fast/insert.ts`, `src/mysql-fast/select.ts`, `src/mysql-fast/ddl.ts`, `src/mysql-fast/show.ts`, `src/mysql-fast/update.ts`, `src/mysql-fast/delete.ts`, `difftest/b19.mts`, `difftest/b5.mts`, `package.json`. |
| T3 | Paired timing after 4p | done | Driver, 5 pairs: baseline 6,098.5 ms/pass, candidate 2,572.5 ms/pass; ratios 2.464, 2.331, 2.101, 2.392, 2.368; median 2.37x. 9,955 calls/s vs 4,199. 10x not met. Load average 1.26 at start (2 CPUs). Declined baseline time 2,227 ms (`reasons.mts` rerun on a quieter machine; the 2,466 ms in 4p was a noisy reading). Result: `bench-results/timing-2026-12-15T17-26-46-332Z.json`. |
| 4q | CREATE DATABASE/SCHEMA, CREATE [UNIQUE] INDEX | done | Handled 17,162 of 25,610. All gates green; `src/mysql-fast/create-db-index.ts`, `src/mysql-fast/create.ts`, `difftest/b20.mts`, `package.json`. |
| 4r | Nested derived tables | done | Handled 17,330 of 25,610. All gates green; `src/mysql-fast/select.ts`, `difftest/b21.mts`, `package.json`. |
| 4s | Parenthesized join groups | done | Handled 17,446 of 25,610. All gates green; `src/mysql-fast/select.ts`, `src/mysql-fast/ast.ts`, `src/mysql-fast/create.ts`, `difftest/b22.mts`, `package.json`. |
| 4t | More ordinary functions | done | Handled 20,561 of 25,610. All gates green; added 113 names. |
| T4 | Paired timing after 4t | done | Driver, 5 pairs: baseline 6,066.5 ms/pass, candidate 1,680.6 ms/pass; ratios 3.559, 3.721, 3.658, 3.624, 3.603; median 3.62x. 15,238 calls/s vs 4,222. 10x not met. Load average 1.07 at start (2 CPUs). Main agent spot-checked 48 keyword-like function forms (CHAR, NOW, DATE, YEAR, DATABASE, REPLACE, LOCATE, ...) against the baseline: 0 differences. Result: `bench-results/timing-2026-12-15T18-55-01-699Z.json`. |
| 4u | Hex/bit literals, CAST DATETIME(n), CAST AS JSON | done | Handled 20,861 of 25,610. All gates green; `src/mysql-fast/scanner.ts`, `src/mysql-fast/expressions.ts`, `src/mysql-fast/functions.ts`, `src/mysql-fast/constants.ts`, `difftest/b24.mts`, `package.json`. |
| B1 | esbuild target `node24` | done | Node bundles (`build/*.js`, `build/*.mjs`) and `difftest/build-candidate.mts` now use esbuild target `node24`; UMD bundles keep `es2017`. Removes the `__publicField` class-field helpers from the hot constructors. All gates green. |
| T5 | Paired timing after 4u and B1 | done | Driver, 5 pairs: baseline 6,068.5 ms/pass, candidate 1,591.8 ms/pass; ratios 3.773, 3.874, 3.744, 3.818, 3.826; median 3.82x. 16,088 calls/s vs 4,220. 10x not met. Load average 1.36 at start. Build `d56e3b383ff7…`. Result: `bench-results/timing-2026-12-15T19-24-39-278Z.json`. |
| P1 | Fast-path speed: unrolled precedence chain (`parseExpression` parses one unary operand, returns it when the next token cannot extend any level, otherwise runs each level's loop innermost first via `climbFrom`/`comparisonFrom`); shared named operator matchers; scanner skips `toUpperCase` for words with no lowercase letter; `finishColumnList` rewrites only the qualifier, no split/join or second dedupe pass | done | Done by the main agent after a Haiku agent made no net change in two attempts. Handled-corpus loop 239 → 169 ms/pass (−29%, 5 paired runs each, identical output on all 25,610 calls). `time-handled.mts` handled speedup 27.8x (17.4x at T4, 20.5x measured just before this change). All gates green (one `test:only` run had a load-related flake; 3 reruns 1,756 passing). |
| T6 | Paired timing after P1 | done | Driver, 5 pairs: baseline 6,065.1 ms/pass, candidate 1,509.4 ms/pass; ratios 3.881, 4.083, 3.996, 3.929, 4.018; median 4.00x. 16,967 calls/s vs 4,222. 10x not met. Handled work is about 169 ms of the 1,509 ms; Peggy fallback on the 22.5% of baseline time still declined is about 1,340 ms. Coverage is the lever again. Load average 1.14. Build `117cd7122cf9…`. Result: `bench-results/timing-2026-12-15T19-54-03-388Z.json`. |
| 4v | ODKU, INSERT SET, DROP DATABASE/SCHEMA, REPLACE | done | Handled 21,368 of 25,610. All gates green; insert.ts, ddl.ts, mysql-fast.ts, expressions.ts, functions.ts, context.ts, difftest/b25.mts, package.json. |
| T7 | Paired timing after 4v | done | Driver, 5 pairs: baseline 6,051.0 ms/pass, candidate 1,433.0 ms/pass; ratios 4.159, 4.251, 4.223, 4.298, 4.239; median 4.24x. 17,872 calls/s vs 4,232. `target.met` false, oracle 0 differences. `time-handled.mts`: handled speedup 26.2x over 79.1% of baseline time. Load average 1.06. Build `4c2c16d42698…`. Main agent reran all five gates: build, 1,756 passing, type tests, difftest (25 scripts, 0 failing inputs), bench:gates (0 differing IDs, 25,603 ok, semantics 115,990/115,990). Result: `bench-results/timing-2026-12-15T20-32-44-746Z.json`. |

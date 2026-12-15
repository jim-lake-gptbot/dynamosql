# Next steps for the 10× MySQL parser

Resume at **4w** on `fast-parser`. Implement the changes in TypeScript under `src/mysql-fast/` and its wrapper in `src/mysql-fast.ts`. Use [the test guide](FAST_PARSER.md) for commands and [the T7 results](BENCH_TODO_STATUS.md) for the starting measurements. Update the status file after each milestone with the first remaining failure or the next highest-cost production.

The goal is **10× on the entire DynamoSQL corpus with identical Peggy output**. Keep the public API, the caller in `apps/dynamosql/src/query.ts`, and the timed loop unchanged. Parse fresh SQL on every call. Keep caches, fixture-specific dispatch, counters and per-call clocks out of the release path.

## 4w. Restore reproducibility and fix compatibility first

- [ ] **Make timing work from a clean checkout.** Run from `packages/node-sql-parser` on Node 24. Use one checkout. Run `npm ci`, `node bench/manifest.mjs verify` and `npm run build` before benchmarking. The frozen reference is `bench/baseline/mysql.mjs` and the rebuilt candidate is `build/mysql.mjs`. Keep the committed baseline, oracle and manifest identities unchanged.
- [ ] In `bench/mysql.mjs`, `ensureBaselineOracle()` writes `counts: null` when unpacking the verified gzip. `loadOracleExpectations()` then destructures it and throws. Derive counts from the verified oracle outcomes outside the timed loop. Count elements in array results and one statement for each other success. Handle existing null metadata too. Test a fresh results directory and a second run using the materialized files. Expect 25,610 calls, 25,603 successes, 7 errors and 25,603 statements for this manifest.
- [ ] **Add failing regressions before changing the parser.** Save minimized inputs under `difftest/regressions/` and wire replay into `npm run difftest`. Compare both `parse()` and `astify()` against the frozen bundle. These cases reproduced on `a6c1e1e` outside the frozen corpus.

| SQL | Frozen Peggy behavior | Fast path at T7 |
| --- | --- | --- |
| `SELECT TRUE1` | Syntax error | Column reference |
| `SELECT DISTINCT1 FROM t` | DISTINCT applied to numeric literal 1 | Column named DISTINCT1 |
| `SELECT 1 AND1` | Logical AND of two literals | Alias AND1 |
| `SELECT u&'abc'` | Unicode string | Bitwise AND |
| `UPDATE t SET x=true1` | Syntax error | Successful UPDATE |
| `ROLLBACK TO savepoint_foo` | Savepoint `_foo` | Savepoint `savepoint_foo` |
| `ROLLBACK TO savepoint1` | Syntax error | Successful ROLLBACK |
| `SET global1 = 1` | GLOBAL scope, numeric target | Unscoped name `global1` |
| `SET session1 = 1` | SESSION scope, numeric target | Unscoped name `session1` |
| `SET @x = constructor.y` | Rewrites the qualifier in `columnList` | Keeps `constructor` |

- [ ] Check `pegjs/common/keyword/core.pegjs` and `pegjs/mysql.pegjs` for the difference between `!ident_start`, `!ident_part` and literals without a boundary. Check `pegjs/common/literal/string-basic.pegjs` for `u&`. Preserve Peggy's behavior even when it looks surprising. Decline ambiguous forms early with `UNSUPPORTED` and pass the original input and options to Peggy once. Avoid global token splitting that changes valid identifiers.
- [ ] Add bounded, deterministic differential generation for keyword prefixes followed by digits, dollars, underscores and letters, quoted names, comments, casing, whitespace and adjacent literals. Exercise projection, alias, predicate, SET and transaction contexts. Require fast hits on supported controls and declines on Peggy errors. Run success → failure → success on the **candidate** instance and check mutation isolation. Log the seed and first differing path.

## 4x. Recover shared expression costs

- [ ] Change `difftest/reasons.mts` to rank first declines by production, then break each group down by token. Sum each occurrence's median baseline time once, retaining duplicates. Include counts, milliseconds, share of declined time, representative SQL and failure offsets. Preserve scanner failures when a parser would otherwise report only `unexpected-end`. Measure again after each change because a later unsupported token can still force fallback.
- [ ] Implement ordinary function calls through the generic `proc_func_name` alternative in `pegjs/mysql.pegjs`. Preserve earlier special productions, reserved names, semantic predicates, argument shape, spelling and metadata. Test nested calls, empty arguments, whitespace before `(`, invalid calls and collisions with aggregates, CAST, TRIM, JSON_VALUE, date functions and window syntax. Keep uncertain forms on Peggy.
- [ ] Extend LIKE and NOT LIKE to double-quoted patterns in `expressions.ts` and `show.ts`. Match the literal node type. Check adjacent literals, COLLATE, ESCAPE and invalid suffixes.

A local diagnostic on T7 found 732 additional matching calls from generic dispatch and 200 from double-quoted LIKE. Together they handled 934 additional calls, about 19% of estimated fallback time. These are exploratory results. Validate each change independently with the full gates and paired timing.

## 4y. Expand the highest-cost remaining grammar

- [ ] Reuse SELECT parsing for scalar subqueries, IN, EXISTS and INSERT … SELECT. Test nested wrappers, parentheses, alias scope and the order of `tableList` and `columnList` snapshots.
- [ ] Rank window functions with OVER, UNION, LATERAL, JSON_VALUE, JSON extraction operators, TRIM and remaining DDL by measured recoverable milliseconds. Implement one production at a time. Check clause ownership for ORDER BY and LIMIT around set operations.
- [ ] Track early and late declines. If late declines dominate, recognize unsupported forms earlier. If handled work dominates, profile the built candidate before optimizing it. When repeated ordered choices slow progress, prototype generated lookahead for one costly family and compare it with the handwritten version.

## 4z. Measure client SQL separately

- [ ] Add a separate workload covering trailing semicolons, leading and inline comments, placeholders, Unicode, escapes and batches. Ordinary fixtures strip line comments and split on semicolons. At T7, adding a trailing semicolon or prepending `/* client */ ` to each input independently reduced fast hits to zero.
- [ ] Preserve raw result shape, including arrays for terminated statements, quoted delimiters and error locations. Report this workload separately and leave the frozen score unchanged.

## Verification and completion

Run [all correctness checks](FAST_PARSER.md#running-the-checks) after each milestone. Verify full parse metadata for handled inputs as well as the raw AST oracle. Preserve key order, missing versus undefined properties, array properties, numeric edge cases and ordered error fields. Keep unsupported options and unconsumed suffixes on Peggy. Exercise both `src/parser.all.js` and the MySQL virtual module in `rollup.config.js` when changing the wrapper.

Run [paired timing](FAST_PARSER.md#measuring-speed) on an idle machine. Record the revision, build hashes, environment, gate results, fast hits, handled baseline-time share, fallback cost, ms/pass, calls/s, MiB/s, five paired ratios, drift and result paths. Compare the candidate to the same-session baseline. Recheck noisy or borderline results.

At T7, 26.2× on handled work covered 79.1% of baseline time. If that speed holds, the model `r + (1 - r) / 26.2 <= 0.10` allows about 6.4% of baseline time on Peggy before miss overhead. Here `r` is the fraction of baseline **time** that falls back. Aim above 93.6% time coverage and measure the actual mixed pass.

Mark complete only when all correctness checks pass, the baseline hash matches its pinned identity, the candidate hash matches the intended distinct build and `target.met` is true. The timing driver uses the ratio of the two medians of process medians. Its exit status alone only establishes oracle equality.

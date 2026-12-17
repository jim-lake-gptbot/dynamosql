# Next steps for the 10× MySQL parser

**Status: complete at 11.0× (T22).** All items below are done; see [the milestone log](BENCH_TODO_STATUS.md). Remaining optional work, toward the 12× stretch goal, is listed at the end. Implement the fixes in TypeScript under `src/mysql-fast/` and its wrapper in `src/mysql-fast.ts`. The first deliverable is a rebuilt parser that passes all 41 cases and runs them automatically. Record progress in [the milestone log](BENCH_TODO_STATUS.md) after each step.

The goal is **10× on the entire DynamoSQL corpus with identical Peggy output**. Keep the public API, the caller in `apps/dynamosql/src/query.ts`, and the timed loop unchanged. Parse fresh SQL on every call. Keep caches, fixture-specific dispatch, counters and per-call clocks out of the release path.

## 1. Restore Peggy compatibility

Run from `packages/node-sql-parser` on Node 24. Use `npm ci` for a fresh checkout. Keep the committed reference, oracle and manifest unchanged.

```sh
node bench/manifest.mjs verify
npm run build
node difftest/replay-t15.mjs
```

On `9bbdedb` the [replay](difftest/replay-t15.mjs) exits 1 with 41 differing SQL inputs, 41 `parse()` differences, 40 `astify()` differences and 8 unexpected acceptances. These counts overlap. Each line shows the SQL and first difference for each affected API. Rebuild before every replay. The script compares the **built** candidate to frozen Peggy.

- [x] **CONVERT (9 cases).** Done in R1. Start in `functions.ts` at `parseConvert`. Compare `parseAdditiveExpr` with Peggy's narrower `proc_additive_expr` and `proc_func_call_args`. A top-level function check misses aggregates and nested calls. In `SELECT CONVERT(SUM(price), CHAR) FROM sales`, Peggy gives SUM type `function`. In `SELECT CONVERT(ABS(a) + 1, SIGNED) FROM t`, the inner call has no `over` property. Peggy rejects `SELECT CONVERT(-a,CHAR)`.
- [x] **Subqueries (5).** Done in R2. Trace `parseSubqueryOperand` in `select.ts` and the scalar and IN callers in `expressions.ts`. Peggy rejects `SELECT x FROM u WHERE x IN (SELECT (a) FROM t)`. It accepts `SELECT (SELECT (a) FROM t)` and sets `expr.ast.parentheses_symbol`. Check both contexts with one and two projected expressions in parentheses.
- [x] **Function arguments (20).** Done in R3. Compare `parseArgList` in `functions.ts` with Peggy's handling of an existing `expr_list`. For `SELECT CONCAT((a,b)) FROM t`, Peggy returns two arguments. Check ordinary and window calls separately before changing shared list handling.
- [x] **Window frames (6) and metadata (1).** Done in R4. Check `parseFrameBound` in `window.ts` against the integer handling in `number.ts` at and above `Number.MAX_SAFE_INTEGER`. Preserve the `bigint` tag and original digits for large ROWS and RANGE bounds. For `SELECT rank() over (partition by 'ab' order by b)`, check `columnList` for `select::null::ab` even though the AST matches.

For each family, narrow the fast path to proven shapes first. Return `UNSUPPORTED` for uncertain forms so the wrapper calls Peggy once with the original input and options. Keep nearby supported forms fast. Fix the grammar decision for the family and avoid matching individual SQL strings.

- [x] Get `different`, `parse`, `astify` and `unexpectedAcceptances` to zero across **all 41**. Done; the replay is the last step of `npm run difftest`. Add the replay to `npm run difftest` in the same change as the fixes. Run [all checks](FAST_PARSER.md#running-the-checks) and record fast hits, declines and any timing cost.

## 2. Test combinations of grammar rules

- [x] Add a bounded, deterministic suite to `npm run difftest`. Done as `difftest/b65.mts` (C1). Cross operands such as `a`, `(a)`, `(a,b)`, `-a`, `ABS(a)+1`, `SUM(a)`, CASE and subqueries with CONVERT, ordinary calls, OVER, scalar projections and IN subqueries. Include malformed neighbors and integer bounds immediately below, at and above the safe limit.
- [x] Compare both public APIs with frozen Peggy, including ordered errors, key order, absent versus undefined properties, array properties, `tableList` and `columnList`. Use the encoder in `bench/oracle.mjs`. Exercise default options, `trimQuery: false`, parser reuse across success → failure → success and mutation isolation.
- [x] Use `difftest/build-candidate.mts` to check `tryFast` directly. Require declines on Peggy errors and fast hits on supported controls for each family. Print the seed or case ID, SQL, fast-path decision and first differing path. Save minimized failures under `difftest/regressions/` and replay them automatically.

## 4z. Measure client SQL separately

- [x] Build a separate diagnostic workload. Done as `difftest/client-sql.mts` (D1). For every manifest occurrence compare unchanged SQL, whitespace padding, a trailing `;` and a leading `/* client */ ` independently. At T15 the first two each hit 24,725 of 25,610 calls. Each of the latter two hit zero. Include separate cases for inline comments, placeholders, Unicode, escapes, quoted delimiters, multiple statements and invalid input.
- [x] Compare each transformed input against Peggy on **that same input**. Check single versus array results, metadata, and original error offsets. Avoid blindly stripping comments or splitting on semicolons. Keep ambiguous cases on Peggy. Report fast hits, fallback counts and elapsed time per group separately from the frozen score.
- [x] Use those measurements to prioritize common client forms. A trailing `;` and leading `/* */` comments are handled (4z-1); inline comments, placeholders and multiple statements still decline. When changing the wrapper, test both `src/parser.all.js` and the MySQL virtual module in `rollup.config.js`. Keep unsupported options and unconsumed suffixes on Peggy.

## Performance and completion

- [x] After correctness and 4z, rerun `difftest/reasons.mts` and `difftest/time-handled.mts` as described in [the test guide](FAST_PARSER.md#measuring-speed). Rank remaining work by recoverable milliseconds. Profile handled work before expanding into LATERAL, nested JSON_TABLE or UNION in derived tables. Treat 12× as a stretch goal for margin. The project target remains 10×.
- [x] Run [all checks](FAST_PARSER.md#running-the-checks) and [paired timing](FAST_PARSER.md#measuring-speed) on the same rebuilt candidate. Record the revision, both build hashes, environment, gate results, replay counts, fast hits, baseline-time coverage, fallback cost, ms/pass, calls/s, MiB/s, five paired ratios, drift and result paths. Repeat borderline or noisy measurements on an idle host.
- [x] Mark complete only with all correctness checks passing, the pinned baseline and intended distinct candidate verified, and `target.met` true. The driver checks the frozen oracle and the ratio of process medians. Its exit code alone cannot establish 10× or compatibility outside the corpus. If work remains, record the first failing SQL and path or the next measured bottleneck.

## Optional: toward 12×

At T22 the candidate takes 545.8 ms/pass, and 12× needs about 500 ms. The remaining 599 declined calls cost about 239 ms of baseline time, plus about 26 ms of failed fast attempts (P4). The largest groups depend on Peggy's shared parse state and need that state modelled exactly before they can be handled:

- [ ] Derived tables inside parenthesized join groups (`table-ref` `(`, 29 calls, about 28 ms). Peggy snapshots the derived table's `columnList` when the group closes (S1).
- [ ] Two derived tables in one FROM (`derived-multiple`, 12 calls, about 10 ms). The second one's `tableList` carries the first one's tables.
- [ ] UNION inside derived tables and parenthesized UNION branches (`derived-close`, 19 calls, about 9 ms).
- [ ] Smaller groups: INSERT ... SELECT ... ON DUPLICATE KEY UPDATE, named windows (`OVER w` with WINDOW), multi-table UPDATE, `USER()`/`CURRENT_USER`, INSERT row alias `AS new`.
- [ ] Handled-path speed: token handling is about 30% of handled self time (P2), but the uniform token shape and other scanner micro-optimizations did not help (P3).

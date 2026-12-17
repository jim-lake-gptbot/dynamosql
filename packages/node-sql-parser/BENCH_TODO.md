# Next steps for the 10× MySQL parser

**Section 1 (T22 fixes) is done (F1-F3, T23); start at section 2.** Earlier note: the T15 replay passed and T22 reached 11.0× on the frozen corpus. Review of `91da264` found three remaining compatibility problems. Fix these before extending the grammar. [The milestone log](BENCH_TODO_STATUS.md#t22-review) separates new regressions from older gaps.

Work from `packages/node-sql-parser` on Node 24. Use `npm ci` on a fresh checkout. Leave the frozen grammar bundle, oracle, manifest, caller in `apps/dynamosql/src/query.ts` and timed loop unchanged. Parse each input afresh. Keep diagnostic counters, caches of previous SQL and fixture-specific dispatch out of the release path.

## 1. Reproduce and fix T22 differences

```sh
node bench/manifest.mjs verify
npm run build
node difftest/replay-t15.mjs
node difftest/replay-t22.mjs
```

The [T22 replay](difftest/replay-t22.mjs) exits 1 on the reviewed build. It prints up to three failures per group. Add `--all` to see every SQL input that differs. Rebuild after source edits. The replay imports `build/mysql.mjs`.

- [x] **LIKE and NOT LIKE, 483 new differences.** In `src/mysql-fast/expressions.ts`, compare `parseLikeRight` and `parseLikeOperand` with `like_op_right` in `pegjs/mysql.pegjs`. Peggy tries `literal` before `comparison_expr`. When the literal succeeds, the fast path can consume too much by parsing a full bitwise expression. Peggy rejects `SELECT a LIKE 1 + 1` and accepts `SELECT a LIKE b + 1`. For `SELECT a LIKE 0b01` compare both the numeric right operand and the resulting alias. Also check the owner of COLLATE in `SELECT a LIKE DATE '2020-03-01' COLLATE utf8_bin`. Keep SOUNDS LIKE separate because its rule explicitly uses `bit_or_expr`. Start by declining ambiguous literal starts, including signed and prefixed numbers. Preserve supported identifier and function patterns.
- [x] **Escaped column defaults, 22 older differences.** In `src/mysql-fast/create-table.ts`, `parseDefaultLiteral` slices the raw single-quoted token. For `CREATE TABLE t (a TEXT DEFAULT 'a\nb')` Peggy returns a newline and the candidate retains the backslash and letter. Compare the scanner's decoded `token.value` against Peggy for CREATE and ALTER. Cover the five control escapes, doubled quotes, unknown escapes, backslashes, double quotes and parenthesized defaults. Keep raw-text options such as COMMENT separate.
- [x] **Window metadata, four older differences.** In `src/mysql-fast/window.ts`, `parseOverClause` checks for `string` tokens but misses `dq`. For `SELECT SUM(x) OVER (PARTITION BY "abc") FROM t`, compare the full `columnList`, including `select::null::abc`. Peggy uses `column_clause` for PARTITION BY. Verify ORDER BY separately. A narrow decline is sufficient until metadata order is proven.
- [x] **Prevent recurrence.** Require zero differences across all 1,721 cases and all 41 T15 cases. Add the T22 replay to `npm run difftest` with the fixes. Extend the source-level suites with fast-hit controls and explicit declines on Peggy errors. Include WHERE, UPDATE and DELETE contexts, both quote styles and adjacent operators. Check default trimming, `trimQuery: false`, mutation isolation and success → failure → success on one candidate. Compare both public APIs, including ordered error fields, key order and missing versus undefined values.

When a form is uncertain, return `UNSUPPORTED` and let the wrapper call Peggy once with the original input and options. Preserve the public API. Run [all checks](FAST_PARSER.md#running-the-checks) and record any coverage cost before moving on.

## 2. Measure fallback cost on the fixed build

- [ ] Recompute first declines with `difftest/reasons.mts` and measure handled work with `difftest/time-handled.mts`. Retain duplicate occurrences. Remeasure failed fast attempts in separate processes with and without `tryFast`. The 26.5 ms P4 estimate came from 885 fallbacks. T22 has 599 and the fixes may change that count again.
- [ ] Prioritize by recoverable milliseconds. At the recorded T22 baseline of 6,002.2 ms/pass, 12× needs 500.2 ms/pass, about 45.6 ms below the recorded candidate. Recalculate this gap against the same-session baseline. Measure the entire pass after each change because another feature can still force fallback.

## 3. Prototype a faster Peggy fallback

- [ ] Use a separate experimental build under `bench-results/`. Keep the production build and pinned Peggy reference intact. Compare the same corrected fast path with either stock Peggy or an optimized fallback. Also test each fallback directly so fast hits cannot hide compiler mistakes.
- [ ] First try deferring expectation tracking on successful parses. On an ordinary parse failure, rerun stock Peggy on the original SQL with fresh state and the original options. Check action-thrown errors, observable side effects, failed speculative branches, locations, `found` and ordered `expected` including duplicates. Send unsupported modes straight to stock Peggy.
- [ ] Measure ASCII keyword matching and whitespace scanning separately and together. Fold ASCII once, retain original token spelling and offsets, and leave non-ASCII input on stock Peggy until verified. Preserve comments, whitespace values and required separators. Track bundle size, cold start, memory and invalid-input latency as well as warm throughput.
- [ ] If further gains justify it, prototype FIRST-set dispatch on `primary` using the grammar AST. Skip only provably impossible branches. Preserve the order of overlapping alternatives and treat nullable rules, predicates and actions conservatively. Include `SELECT INTERVAL(1,2)` and invalid `SELECT (` as controls. Blanket Peggy memoization previously changed the AST and error expectations.
- [ ] Use the [paired protocol](FAST_PARSER.md#measuring-speed) for the frozen score. Separately compare stock versus optimized fallback on the same fixed parser in alternating fresh processes. Require reproducible improvement and identical outputs before proposing a release change. Keep experiments reversible.

## 4. Follow the measurements

- [ ] Rerun `node --import tsx difftest/client-sql.mts`. Add combined comments plus terminators, inline comments, placeholders and batches as separate groups. Compare each input to Peggy on the identical text. Preserve array shape, quoted delimiters, hints, version comments and error offsets. Check both wrapper entry points when changing routing.
- [ ] If derived tables still dominate, isolate the metadata snapshot rules before handling join groups, multiple derived tables or UNION branches. Check which ON references exist at group close and whether a later derived table inherits earlier tables. Use the S1 examples in the milestone log. Revisit named windows and remaining DML only when their cost warrants it.
- [ ] Record the revision, hashes, environment, check results, fast hits, fallback time, ms/pass, calls/s, MiB/s, five paired ratios, drift and output paths. The target is **10× with exact compatibility**. Treat 12× as a stretch goal. A green `target.met` alone does not cover the differential suites. For unfinished work, leave the first failing SQL and differing path or the next measured bottleneck in the log.

# Exact DECIMAL without slowing down small values

Implement this in `apps/dynamosql`. Read the root and package AGENTS.md first. Run the commands below from the package directory. Keep this file as the implementation checklist and append the measured results here.

## 1. Capture the baseline before touching production code

- [ ] Record the starting commit. Add `test/bench/scenarios/decimal.ts` and register `decimal` in `test/bench/scenarios/index.ts`. Follow `select_group.ts`, `seed.ts` and `CaseDef`. Commit the benchmark changes alone. This commit is **A**. Keep a separate worktree at A for repeat comparisons. Use the same harness on both revisions.
- [ ] Seed deterministic MEMORY tables in setup. Use integer cents and decimal strings, including negatives, zero and NULL. Use values that work on both versions for timing. Put precision failures in separate correctness tests. Keep setup outside measured rounds and reset mutations before each repeat. Stream all results, count rows read and check row counts. Validate actual values outside timing with companion SQL tests. The benchmark stream only counts rows.
- [ ] Give each workload its own case ID. Use enough rows or repeated statements to make the timed portion stable. Include a point-query loop to catch extra compile cost. Keep stock scenarios unchanged.

| Workload | Cases to measure separately |
| --- | --- |
| Existing paths | Stock point reads, scans, joins, grouping, sorting, inserts and updates. Add INT, BIGINT and DOUBLE arithmetic controls with no DECIMAL columns. |
| Small | DECIMAL(10,2) projection, predicate, indexed lookup, addition, safe multiplication by DECIMAL(4,0), SUM, AVG, insert and update. Include DECIMAL(15,2) at the cutoff. |
| Widening | DECIMAL(10,2) × DECIMAL(10,2), then a nested product plus tax minus discount. |
| Wide | DECIMAL(16,2) and DECIMAL(30,10) projection, comparison, arithmetic, grouped SUM and sort. Report baseline failures separately. |

Run the first command on A now. After implementation, run the second on the candidate commit **B**, then compare. Use the explicit JSON paths below even if the shell wrapper prints a timestamped default.

```sh
npm run bench -- --target=dynamosql-memory --scenario=decimal,select_point,select_scan,join,select_group,sort,insert,update --scale=small --rounds=7 --out=/tmp/decimal-A1.json
npm run bench -- --target=dynamosql-memory --scenario=decimal,select_point,select_scan,join,select_group,sort,insert,update --scale=small --rounds=7 --out=/tmp/decimal-B1.json
npm run bench:compare -- /tmp/decimal-A1.json /tmp/decimal-B1.json
```

The runner already discards a warmup round. Use the same machine, Node version, dependencies, heap, data and flags. Run sequentially. Repeat in reverse order B2 then A2 with fresh output names. During iteration use `--scenario=decimal/<case>` for the case under investigation.

## 2. Add failing tests, then implement the representation

- [ ] Follow the existing fixtures in `test/expression`, `test/memory`, `test/client_opts` and `test/mvcc_select/mvcc_boot_decimal*`. Compare to MySQL. Assert exact text and field precision/scale where applicable. Include direct internal type assertions so client formatting cannot hide a wrong representation.
- [ ] Add `src/lib/types/sql_decimal.ts` and include `SQLDecimal` in `MysqlValue` in `types/value_type.ts`. Paths below are relative to `src/lib`. Use an immutable class with readonly `coefficient: bigint` and `scale: number`. For example, `-12.340` is `(-12340n, 3)`. Keep precision in type metadata. Provide fixed-scale `toString()` and explicit lossy `toNumber()`. Avoid implicit numeric coercion and external dependencies.
- [ ] Choose by declared or inferred precision once. DECIMAL/NUMERIC with precision ≤ 15 stays a JS number in SQL units (`12.34` stays `12.34`) in rows and results. Precision > 15 uses SQLDecimal even for zero. Use exact arithmetic when intermediate bounds are unknown. Preserve NULL. Keep `GetValueResult`, `RowFunc`, async slots and evaluation order unchanged. Return wide values directly through `value` or `func`. Skip secondary coefficient readers and extra AST passes.
- [ ] Centralize exact parsing, scale conversion, rounding, range checks and formatting. Reuse `helpers/sql_conversion.ts` where appropriate. Its `exactDecimalCoefficient` rejects negative shifts, so it cannot handle all assignment rounding. Handle redundant zeros, signs, carry, exponent bounds and strict vs permissive errors. Never parse exact wide input via Number. In `expression/value/get_value.ts` preserve the parser's decimal literal before the current `Number(expr.value)` conversion. Keep exponent literals approximate. Check bound values, `cast.ts`, `convert.ts` and `engine/helpers/cell_convert.ts`, including the fallback that converts a scaled integer back to Number.

## 3. Compile arithmetic once

- [ ] Use `getExprMysqlType` and the existing operator factories in `expression/value/operators.ts`. Preserve integer, floating-point, string, temporal and interval semantics. Keep decimal checks out of unrelated row callbacks. Precompute scale factors, constant operands and overflow limits. Preserve constant folding, NULL propagation and deferred errors.
- [ ] For already quantized small values, recover integer units with `Math.round(value * factor)`, where `factor = 10 ** sourceScale`. For two DECIMAL(10,2) operands, compute `(Math.round(a * 100) + Math.round(b * 100)) / 100`. This recovers stored units only. Never use this shortcut to round arbitrary inputs or ties. Avoid text conversion, BigInt and wrapper allocation when the entire operation is provably safe.
- [ ] Bound each intermediate, including scale alignment and multiplication. Widen operands **before** unsafe operations. Rescale integers exactly for addition, subtraction and comparison. Multiply coefficients and add scales. Use integer quotient and remainder for exact division and rounding. Preserve division precision increment, SQL limits, signed rounding, overflow and divide-by-zero behavior at each node. Cover unary signs, DIV, MOD, ROUND and TRUNCATE. Check type inference in `expression/mysql_type` against MySQL.
- [ ] For SUM and AVG, keep primitive accumulator state. For small inputs of precision p, flush the integer subtotal into a bigint after at most `floor(Number.MAX_SAFE_INTEGER / (10 ** p - 1))` non-NULL terms. Include the final partial batch. Track non-NULL count independently, including exact batch boundaries. Benchmark against checked addition for high p, where batches are short. Keep wide totals exact and divide AVG once at the required scale. Cover BIGINT totals, DISTINCT and window add/remove. Materialize only the final aggregate result.

## 4. Keep values exact throughout the engine

- [ ] Update `expression/value/func_comparison.ts`, MIN/MAX, DISTINCT, grouping, joins, `helpers/sort.ts` and change detection in `expression/evaluate.ts`. Compare decimal/integer values by aligned coefficients. Preserve approximate mixed-type rules. Normalize equal keys to the same scale. Never use object identity or a floating-point conversion for wide equality.
- [ ] Check `helpers/key_type_convert.ts`, `convert_key.ts` and `convert_key_nullable.ts` for single, composite and nullable memory keys. Route wide keys to exact coefficients and retain existing small-key specializations. Both converters are generated by `scripts/make_convert_key_ts.ts`. Leave generated files untouched and select a separate wide-key converter when constructing an index with wide parts. Preserve collation and NULL rules for the other parts.
- [ ] In `engine/mvcc/select.ts`, `values.ts` and `write.ts`, pass wide coefficients directly between the codec and SQLDecimal. Preserve the existing small N and wide B formats, index bytes and safe pushdown restrictions. Verify existing data remains readable. Audit raw DynamoDB conversion and reject unsupported precision instead of silently rounding. No schema migration.
- [ ] Keep the mysql2-compatible interface in `helpers/type_cast_helper.ts`. Return fixed-scale strings by default and numbers for `decimalNumbers: true`. Verify server results, casts to text, and mixed CASE/COALESCE results. Keep internal objects out of client output.

## 5. Verify and report

- [ ] Test precision 15/16 and 65, scale 0/30, adjacent values 9007199254740992 and 9007199254740993 as both quoted input and unquoted decimal literals with fractional digits, equal trailing zeros, signed half ties, cancellation, unsigned range errors and overflow after rounding. Verify `99999999.99 * 99999999.99` yields `9999999998000000.0001`. Exercise NULL-only groups, aggregate batch boundaries and crossing the safe integer limit. Verify equality, ordering, duplicate keys, indexed vs scan results, unchanged updates and MVCC round trips.
- [ ] Iterate with focused `npm run test:single -- <test-file>` runs. Finish with `npm run ts:check && npm run lint && npm test`. Run affected slow coverage once at the end. Report failed, skipped or blocked checks explicitly.
- [ ] Run B and the reverse pair from section 1. Append the A/B commit IDs, environment, exact commands, test results and a table by **case and size** with median wall time before/after, percent change, throughput, peak heap delta and GC time. Check matching row counts and statuses. Keep raw logs in `/tmp`. Report newly supported cases separately from speed comparisons.
- [ ] Target no reproducible slowdown on existing or small-decimal paths. Investigate any repeated slowdown, especially ≥ 5% or higher GC cost. Repeat suspect cases with larger inputs and paired runs. Fix regressions and remeasure. Report remaining tradeoffs or noisy results explicitly. A faster average cannot compensate for a slower control case. Never sacrifice exactness to pass a timing check.

## Benchmark results

### 1. Commits and environment

- Commit A (baseline): `1d9ec0e3`, "Add decimal benchmark scenario".
- Commit B (candidate): `e418acf4`, "Exact wide DECIMAL arithmetic and storage" (branch `exact-decimal`).
- Node: v24.22.1.
- Machine: `Linux build2d 7.0.0-1012-aws #12-Ubuntu SMP PREEMPT Tue Aug 11 15:16:13 UTC 2026 aarch64 GNU/Linux`, 2 CPUs (`nproc`).
- Heap setting in the output (`heapMb`): 2048.
- Runs were sequential in this order: A1, B1, B2, A2. A2 ran from the git worktree at `/tmp/dynamosql-A`. Each run used this command, with `--out` set to the matching file in `/tmp`:

```sh
npm run bench -- --target=dynamosql-memory --scenario=decimal,select_point,select_scan,join,select_group,sort,insert,update --scale=small --rounds=7 --out=<file>
```

- Test result for the last full fast-suite run on this code (`/tmp/dynamosql-test-20270101-212423-33609.txt`): the log has no total line. Summing its passing and pending lines gives 29266 passing and 804 pending. The log has no failing line.

### 2. Case status

All four runs have 94 cases: 88 OK, 6 SKIP, 0 FAIL. The six SKIP cases are join cases at size 10000: `join/cross_k2`, `join/inner_equi`, `join/left_half`, `join/using`, `join/self_join`, and `join/three_way_chain`. Each records the error `pairs 100000000 exceed --max-pairs 20000000`, so the join is larger than the benchmark pair limit.

Consistency check output: `consistency problems: none`

### 3. Wide and widening cases

The cases `decimal/wide_projection`, `decimal/wide_comparison`, `decimal/wide_arithmetic`, `decimal/wide_grouped_sum`, `decimal/wide_sort`, `decimal/widen_product`, and `decimal/widen_nested` are OK in all four runs, and the A runs report them OK too. OK here means the row counts matched across runs. The JSON stores row counts per round, not result values, so OK does not show that exact values were produced. Commit A computes these cases in floating point, so the A and B timings cover different arithmetic. Exact output is checked by the SQL tests added in commit B. The timings for these cases are benchmark data, not evidence of the new capability.

### 4. Speed comparison

Medians of wall time in milliseconds. B/A % compares the median of B1 and B2 with the median of A1 and A2. The spread column is the absolute difference between A1 and A2, as a percent of their median. The script prints the 20 largest B/A increases and the 5 largest decreases, which is 25 of the 88 OK cases.

```
id | A1 | A2 | B1 | B2 | B/A% | A1-A2 spread%
decimal/wide_comparison|10000 | 190.48 | 188.93 | 454.23 | 446.27 | 137.3 | 0.8
join/left_half|10 | 1.17 | 1.16 | 2.71 | 2.59 | 127.0 | 0.8
decimal/wide_sort|10000 | 490.67 | 480.61 | 839.04 | 837.07 | 72.6 | 2.1
decimal/small_cutoff15|10000 | 450.32 | 451.14 | 662.31 | 664.50 | 47.2 | 0.2
select_group/low_cardinality|10000 | 10.59 | 12.80 | 16.47 | 17.67 | 45.9 | 18.9
decimal/wide_grouped_sum|10000 | 126.37 | 120.78 | 181.23 | 171.11 | 42.6 | 4.5
sort/index_limit_10|10000 | 2.55 | 2.61 | 3.65 | 3.61 | 40.7 | 2.2
decimal/widen_product|10000 | 429.20 | 428.46 | 597.35 | 599.05 | 39.5 | 0.2
select_group/high_cardinality|10000 | 16.96 | 16.11 | 23.78 | 21.90 | 38.1 | 5.1
decimal/widen_nested|10000 | 1211.05 | 1218.72 | 1623.54 | 1596.53 | 32.5 | 0.6
select_scan/aggregate|10000 | 13.74 | 14.61 | 16.77 | 17.94 | 22.4 | 6.2
join/three_way_chain|100 | 11.35 | 11.48 | 13.90 | 13.39 | 19.5 | 1.2
insert/batch_100|10000 | 20.47 | 20.94 | 24.93 | 23.76 | 17.6 | 2.2
select_scan/limit_100000|10000 | 12.69 | 12.79 | 14.20 | 15.76 | 17.6 | 0.8
decimal/wide_projection|10000 | 254.59 | 254.02 | 298.95 | 291.17 | 16.0 | 0.2
insert/batch_1000|10000 | 18.54 | 19.49 | 22.48 | 21.09 | 14.6 | 5.0
sort/index_full_asc|10000 | 18.64 | 17.73 | 20.15 | 20.26 | 11.1 | 5.0
select_scan/order_by_contrast|10000 | 29.27 | 29.43 | 33.17 | 31.73 | 10.6 | 0.6
insert/on_duplicate_key_update|10000 | 120.00 | 113.82 | 130.27 | 125.80 | 9.5 | 5.3
join/self_join|10 | 0.89 | 0.88 | 0.98 | 0.94 | 8.3 | 1.3
best:
sort/primary_key_full|10000 | 18.98 | 18.82 | 18.00 | 18.12 | -4.5 | 0.8
select_scan/filter_selective|10000 | 8.24 | 9.81 | 8.80 | 8.35 | -5.0 | 17.4
update/no_op|10000 | 15.53 | 16.09 | 14.28 | 14.76 | -8.1 | 3.5
select_scan/limit_10|10000 | 1.98 | 3.55 | 2.55 | 1.91 | -19.4 | 56.7
decimal/wide_arithmetic|10000 | 869.24 | 872.87 | 483.73 | 479.06 | -44.7 | 0.4
```

The script reports 30 of 88 cases at or above +5%.

Noise: these cases have an A1-A2 spread above 5%, so the run-to-run variation is too large to resolve a B/A change: `select_group/low_cardinality` (18.9%), `select_group/high_cardinality` (5.1%), `select_scan/aggregate` (6.2%), `insert/on_duplicate_key_update` (5.3%), `select_scan/filter_selective` (17.4%), and `select_scan/limit_10` (56.7%).

Small cases: the join cases at size 10 (`join/cross_k2`, `join/inner_equi`, `join/using`, `join/self_join`) have A medians near 1 ms, so small absolute differences make large percentages.

### 5. Open items

These slowdowns are not explained yet:

- `decimal/small_cutoff15` (+47.2%, spread 0.2%). Candidate cause: the expression `c15 + 1.25` has result type DECIMAL(16,2), so it correctly takes the exact path. The cost is `decimalFromValue` converting the narrow operand on every row, at 28.9% self time in one CPU profile. A candidate fast path for narrow operands has not been measured yet.
- `decimal/wide_comparison` (+137.3%), `decimal/wide_sort` (+72.6%), `decimal/wide_grouped_sum` (+42.6%, spread 4.5%), `decimal/wide_projection` (+16.0%).
- `decimal/widen_product` (+39.5%), `decimal/widen_nested` (+32.5%).
- `sort/index_limit_10` (+40.7%).
- `join/left_half` at size 10 (+127.0%). The absolute change is about 1.5 ms, from about 1.17 ms to about 2.65 ms.
- `join/three_way_chain` at size 100 (+19.5%), `join/self_join` at size 10 (+8.3%, sub-ms).
- `insert/batch_100` (+17.6%), `insert/batch_1000` (+14.6%).
- `select_scan/limit_100000` (+17.6%), `select_scan/order_by_contrast` (+10.6%).

Ten more cases are at or above +5% but are not in the printed table. They are in the JSON only. Among them is `decimal/small_sum_avg` (+7.4%), which is on a small-decimal path. The others are `sort/filesort_limit_10`, `sort/index_offset_1000_10`, `sort/composite_eq_limit_10`, `sort/index_limit_desc_10`, `sort/index_range`, `join/cross_k3` at size 20, `join/cross_k2` at size 100, `insert/batch_10`, and `insert/replace`. None of these has been diagnosed.

Only `decimal/small_cutoff15` has a candidate cause, described above. The other items are undiagnosed.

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

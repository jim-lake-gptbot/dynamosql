# Finish exact DECIMAL support

Work on `exact-decimal` in `apps/dynamosql`. Read both AGENTS.md files. Implement the fixes below, add regression tests and measure the result. Keep this file as the only DECIMAL checklist. Put the final measurements here.

## Keep the current architecture

- Precision ≤ 15 stays a JS number in SQL units. Wider DECIMAL values use immutable `SQLDecimal(coefficient: bigint, scale: number)` through the existing `MysqlValue` interface. Keep the checked narrow conversion in `helpers/exact_decimal.ts`. Leave `GetValueResult`, async slots, the parser and MVCC storage formats alone.
- Preserve MySQL type promotion, strict write errors, NULL behavior, evaluation order, constant folding and field metadata. Keep fixed-scale string output by default and the existing `decimalNumbers` option. Keep exact AVG and the raw engine limits documented in `RAW_ENGINE.md`.
- Paths below are relative to `src/lib`. Capture baseline A1 from the last section first. Use focused tests and benchmark cases during development.

## 1. Add regression cases before fixing the code

Extend the existing SQL fixtures and register any new fixtures. Compare against MySQL. Check exact output text and metadata. Exercise both constant expressions and column operands. Reproduce these examples through the SQL engine before changing the handlers.

| Expression | Expected numeric value |
| --- | ---: |
| `MOD(9007199254740993.0, 2)` | 1 |
| `MOD(0.3, 0.1)` | 0 |
| `ABS(-9007199254740993.0)` | 9007199254740993 |
| `ROUND(1.00499999999999999, 2)` | 1.00 |
| `CAST(1.00499999999999999 AS DECIMAL(5,2))` | 1.00 |
| `TRUNCATE(1.99999999999999999, 2)` | 1.99 |
| `CAST(9007199254740993.0 AS SIGNED)` | 9007199254740993 |

- [ ] In `expression/value/func_math_basic.ts`, `func_math_advanced.ts`, `cast.ts` and `convert.ts`, use the input precision when choosing exact conversion. Round or truncate the coefficient before narrowing the result. Handle ABS, FLOOR, CEIL, signed/unsigned casts, negative places and values just below, at and above both signs of a tie.
- [ ] Share remainder semantics across `MOD(a,b)`, `a MOD b` and `a % b`. Test negative operands, differing scales, fractional divisors and zero. Verify `/`, `DIV`, `div_precision_increment`, overflow and rounding against MySQL. Check inferred and actual precision/scale together for products exceeding 65 digits or 30 fractional places. Preserve intermediate precision until the required rounding step.
- [ ] In `expression/value/func_compare.ts`, use exact comparisons for decimal/integer IN, NOT IN, NULLIF and simple CASE. Check FIELD separately against MySQL's conversion rules. Use adjacent `9007199254740992.0` and `9007199254740993.0`, equal values with different scales, and NULL. Check mixed-width CASE and COALESCE arms with equal scale. Reuse the numeric comparison logic from `func_comparison.ts` where semantics agree.
- [ ] Fix `helpers/stage_keys.ts` and `helpers/window.ts`. Object comparisons can order 10 before 2. Compare coefficients numerically for window ordering and peer detection. Normalize equal decimal partition and group keys. Test ROW_NUMBER, RANK and sliding SUM/AVG over DECIMAL(20,2) values −10, −2, 2, 10, duplicate 2 and NULL. Include a deterministic tiebreaker for row frames and leave ties intact for RANK.
- [ ] Verify raw rejection of wide primary keys, secondary index keys, non-key writes and duplicate-key updates without partial writes. Confirm narrow writes still work. Retain existing wide join, MIN/MAX, DISTINCT, index lookup and MVCC round-trip coverage.

## 2. Restore performance without losing precision

- [ ] **Start with SUM(INT).** The stock scan and grouping cases slowed 33–47%. They use INT columns, but SUM returns DECIMAL. In `expression/value/decimal_arith.ts`, `decimalUnits` sends INT through `toExact`, constructs a decimal and aligns scale zero on every row. Select the accumulator by input type at compile time in `aggregates.ts`, `aggregates_basic.ts` and window handlers. Use checked or bounded number subtotals for native integer inputs, flushing safely to bigint before precision loss. Accumulate BIGINT and same-scale wide coefficients directly. Preserve DISTINCT, signed cancellation, NULL counts, sliding removal, empty frames and final partial batches. Test overflow across the safe integer boundary.
- [ ] **Optimize comparisons and sorting.** Wide comparison and sort slowed 88% and 76%. Share one exact comparator across predicates, ordering and windows. Compare equal-scale coefficients directly. Precompute fixed scale factors and constant operands once. Handle genuinely variable scales separately. Avoid converting keys on every sort comparison. In `helpers/convert_key_wide.ts` and `expression/evaluate.ts`, avoid formatting and reparsing already validated same-scale values. Preserve range checks for untrusted inputs.
- [ ] **Finish small arithmetic.** In `expression/value/operators.ts`, specialize safe +, −, × and remainder at compile time. Recover units with `Math.round(value * factor)` only for already quantized small values. Prove alignment, intermediate arithmetic and result bounds before choosing number operations. Widen before unsafe operations. Avoid string rounding, BigInt and decimal wrappers on safe paths. Avoid repeated type inference and string splitting for ordinary integer literals. Profile wide projection and grouped SUM if regressions remain.

## 3. Measure and validate

Use separate worktrees with identical Node versions, dependencies (including package-local mysql2), machine and heap. Run commands from `apps/dynamosql`. A is `1d9ec0e3`, the original benchmark harness before engine changes. Use `2a8f2a4b` as the additional reference for targeted comparisons with this branch. B is the finished implementation. Keep the same queries and inputs throughout.

```sh
npm run bench -- --target=dynamosql-memory --scenario=decimal,select_point,select_scan,join,select_group,sort,insert,update --scale=small --rounds=7 --out=/tmp/decimal-A1.json
```

- [ ] During iteration restrict `--scenario` to affected cases, starting with `select_scan/aggregate,select_group,decimal/small_sum_avg,decimal/wide_comparison,decimal/wide_sort`. Use fresh output filenames. Run focused tests with complete fixture names, e.g. `npm test -- --grep 'decimal_wide_arith.sql|memory_decimal_sum.sql|memory_decimal_wide.sql'`, so setup and teardown run.
- [ ] Run `npm run ts:check && npm run lint && npm test` as the final gate. Run affected slow coverage once at the end using `npm run test:slow -- --grep '<full fixture names>'`. Record pass, failure, skip and blocked counts. Keep fixtures repeatable.
- [ ] Finish the sequential A1, B1, B2, A2 comparison using the command above in the matching worktrees with distinct output names. Run `npm run bench:compare -- /tmp/decimal-A1.json /tmp/decimal-B1.json` and repeat for A2/B2. Check statuses and row counts. Benchmark counts alone cannot verify numeric results.
- [ ] Report commit IDs, environment, commands and per-case results by size, including both runs, median wall time, percent change, throughput, peak heap delta and GC time. Keep raw logs outside the repo. Investigate every repeatable regression, especially ≥5%, with larger targeted runs. Resolve slowdowns in existing and small-decimal workloads before declaring success. Report remaining wide costs separately, along with any unresolved correctness failures or missing measurements.

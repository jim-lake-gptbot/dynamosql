# Exact DECIMAL follow-up

Work in `apps/dynamosql` on `exact-decimal`. Read root and package AGENTS.md. Preserve the existing number/SQLDecimal split at precision 15, expression interfaces, storage formats and client options. Paths below are relative to this package.

**Report workflow.** This file is the brief. Create a fresh `DECIMAL_STATUS.md` for this run and include it with the implementation. Record results there. The reviewer removes that report when preparing the next brief.

## 1. Reproduce and fix the remaining numeric errors

Collect A1 as described below before starting. Add SQL regressions to the existing decimal fixtures first. The review used isolated handlers. Confirm each case end to end against MySQL 8.4, including field metadata and exact text where relevant. Test both literals and columns.

| Case | Expected |
| --- | --- |
| `SET SESSION div_precision_increment = 0` then `SELECT 7 / 0.07, 14 / 0.07, 7 / -0.07` | 100, 200, −100 |
| `SELECT 0.3 DIV 0.1, -0.3 DIV 0.1, 0.3 DIV -0.1` | 3, −3, −3 |
| `SELECT CAST('1.00499999999999999' AS DECIMAL(5,2))` | 1.00 |
| `SELECT CAST('-1.00499999999999999' AS DECIMAL(5,2))` | −1.00 |

- [ ] In `src/lib/expression/value/operators.ts`, narrow `/` at scale zero and decimal `DIV` can truncate a floating quotient just below an integer. Divide aligned coefficients for exact operands. Bound intermediate shifts before choosing number arithmetic. Use bigint when necessary. Keep approximate arithmetic separate. Test exact multiples, values just either side, nonzero scales, signs, zero divisors, NULL and BIGINT overflow. Restore the original session setting.
- [ ] In `cast.ts`, narrow DECIMAL casts still pass numeric text through `Number(text)`. Round from source digits once, then convert the bounded coefficient to a number. Preserve strict errors, exponent handling, numeric prefixes and clamping. Test below, at and above a tie, including carry into overflow. Compare quoted text, DECIMAL literals and VARCHAR columns.
- [ ] In `func_compare.ts`, `coerceResult` skips conversion when decimal scales match, even across the precision cutoff. Test `COALESCE(n,w)` with `n DECIMAL(10,7)`, `w DECIMAL(20,7)` and rows `(0.0000001,NULL)`, `(NULL,0.0000001)`. The current keys can be `1e-7` and `0.0000001`. Require one GROUP BY group of two and a window partition count of two on each row. Include CASE, negative values, adjacent unequal values and NULL. Normalize at the result boundary using inferred precision and scale. Check `src/lib/helpers/stage_keys.ts` for consistent equality and ordering. Keep the existing trailing-zero regressions.

## 2. Recover performance on existing queries

- [ ] In `src/lib/helpers/sort.ts`, all in-memory sorts allocate a wrapper and key array per row, plus a second output array. Peak heap grew roughly 60–67% in several ordinary sorts. Compare the original direct comparator with selective key precomputation. Keep cheap native keys inexpensive and preserve the wide-sort speedup where possible. Measure time, peak heap and GC together.
- [ ] In `func_comparison.ts` and `decimal_arith.ts`, convert static operands once and precompute scale adjustments when both scales are fixed. The benchmark predicate is `c30 >= -5000.5 AND c16 <> c30`. Avoid per-row conversion of the constant. Keep equal-scale comparisons direct and variable scales correct.
- [ ] Reuse operand and result metadata within each compiled operator. Check the early exits in `usesExactArithmetic`, `narrowAligned` and `unitDigits` for repeated type walks on INT, BIGINT and DOUBLE. Preserve the gains in narrow addition, multiplication and nested expressions. Profile remaining slowdowns before changing unrelated code.

## 3. Run a controlled comparison

Use the existing harness. **A1 and A2 must both run on `1d9ec0e33ed44b3f362842c4e2e01f4269cd075e`.** B1 and B2 must use the identical finished implementation. Use `ef5f2302` only as a separately labeled reference for targeted comparisons. Never substitute it or `2a8f2a4b` for A2.

- [ ] Use separate worktrees. From each package directory check `git rev-parse HEAD`, `node -v` and `node -p "require('mysql2/package.json').version"`. Match dependencies, including package-local mysql2, hardware, heap and flags. Record any uncommitted source diff fingerprint as well as HEAD. Use fresh output paths.
- [ ] Run A1, B1, B2, A2 sequentially, changing the output name each time. Use the same command from the corresponding worktree.

```sh
npm run bench -- --target=dynamosql-memory --scenario=decimal,select_point,select_scan,join,select_group,sort,insert,update --scale=small --rounds=7 --out=/tmp/decimal-A1.json
npm run bench:compare -- /tmp/decimal-A1.json /tmp/decimal-B1.json
npm run bench:compare -- /tmp/decimal-A2.json /tmp/decimal-B2.json
```

- [ ] Verify report revisions, case statuses and per-round counts. Read `gcMs` from the JSON. Repeat regressions ≥5% and material heap increases at larger sizes using targeted `--scenario` cases and `--scale=default`. Prioritize both integer grouping cases, DOUBLE arithmetic, wide comparison/projection/sort/grouped SUM and non-decimal sorts. Measure variation per case. If B changes, rerun affected comparisons on the final version.
- [ ] Iterate with focused npm tests using complete fixture names. At the end run `npm run ts:check && npm run lint && npm test` and `npm run test:slow` once each. Report failures, skips and blockers explicitly.
- [ ] In the new report summarize fixes and test counts, then give before/after medians for both pairs, percentage changes, throughput, peak heap and GC for the targeted workloads and remaining regressions. Identify revisions, environment and commands. Keep raw output in /tmp. Distinguish confirmed regressions from inconclusive measurements. Aim for no reproducible slowdown on ordinary or narrow-decimal queries.

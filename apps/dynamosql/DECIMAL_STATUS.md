# DECIMAL status

Branch `exact-decimal`. Plan: `DECIMAL_PLAN.md` in this directory.

## Code state

- Committed: `e418acf4` "Exact wide DECIMAL arithmetic and storage". Baseline for comparison: `1d9ec0e3` "Add decimal benchmark scenario".
- Uncommitted, in the main tree: a narrow-number fast path in `decimalFromValue` (`src/lib/helpers/exact_decimal.ts`). A JavaScript number takes the fast path only when its scaled integer is a safe integer, fits the precision, and divides back to the same number. Every other input uses the existing string path.
- Uncommitted docs: `RAW_ENGINE.md` (paragraph on wide DECIMAL key and value limits) and `DECIMAL_PLAN.md`.
- Untracked `ALTER.md` and `PARALLEL.md` are not part of this work. Do not commit them.
- Nothing is committed yet. Commit only on request.

## Verification (main tree, with the fast path applied)

- `npm run ts:check`: exit 0.
- `npm run lint`: exit 0.
- `npm test`: 29266 passing, 804 pending, 0 failing. Log: `/tmp/dynamosql-test-20270101-215838-52203.txt`.
- The 15 decimal-related spec files pass when run one at a time with `npm test -- --grep <file>`.

Earlier failures in the `/tmp` worktrees came from their environment, not from the code. Those worktrees lacked the package-level `node_modules`, so `mysql2` resolved to 3.6.1 instead of 3.26.6. With the link added, the baseline passes `decimal_wide_arith.sql` 40/40.

The first fast path (`/tmp/proposal-cutoff15.diff`) was rejected after `--grep decimal` runs reported 24 failures. Those runs used a text fragment, which skips setup statements, so that rejection is not reliable. The failure mechanism for that patch was not identified. The candidate above was tested with full file names.

## Benchmark

Paired runs, in order A1, C1, C2, A2. A is `1d9ec0e3`. C is `e418acf4` plus the fast path. Each run: `npm run bench -- --target=dynamosql-memory --scenario=decimal,select_point,select_scan,join,select_group,sort,insert,update --scale=small --rounds=7`. Each run reports 88 OK, 6 SKIP, 0 FAIL. The six skipped join cases at size 10000 exceed the pair limit. Statuses and per-round row counts match in all four runs.

Values are median wall ms per run. Raw files: `/tmp/cand-A1.json`, `/tmp/cand-C1.json`, `/tmp/cand-C2.json`, `/tmp/cand-A2.json`.

| Case | A (ms) | C (ms) | C vs A |
|---|---|---|---|
| decimal/small_cutoff15 | 451 to 456 | 402 to 404 | -11% |
| decimal/widen_product | 422 | 316 to 322 | -25% |
| decimal/widen_nested | 1212 | 991 to 998 | -18% |
| decimal/wide_arithmetic | 870 to 876 | 469 to 476 | -46% |
| decimal/control_int_arith | 395 to 399 | 400 to 401 | +1% |
| decimal/control_bigint_arith | 409 to 417 | 417 | +1% |
| decimal/control_double_arith | 298 to 304 | 313 | +4% |
| decimal/wide_projection | 254 to 256 | 290 | +14% |
| select_scan/aggregate | 14.4 to 14.6 | 19.0 to 19.6 | +33% |
| select_group/high_cardinality | 16 to 17 | 23 to 24 | +42% (A spread 11.6%) |
| select_group/low_cardinality | 11 to 12 | 16 to 18 | +47% (A spread 8.9%) |
| decimal/wide_grouped_sum | 118 to 119 | 175 to 180 | +50% |
| decimal/wide_sort | 485 to 495 | 856 to 868 | +76% |
| decimal/wide_comparison | 188 to 192 | 354 to 362 | +88% |

Peak heap (`peakDeltaMB`, median) for `decimal/wide_comparison`: A 69.1 MB, C 57.7 MB. An earlier reading of 58.6 MB against 71.2 MB did not repeat, and its source is unknown.

Other changes at or above +5% are in the JSON, and most have high run-to-run spread. The rest of the benchmark is within noise.

Several slowdowns are not explained yet:
- `select_group` and `select_scan/aggregate` use only INT and VARCHAR columns (`seedTable` in `test/bench/seed.ts`), so the decimal path cannot cause them. The `select_scan/aggregate` slowdown repeats in both C runs.
- The wide-value slowdowns (`wide_comparison`, `wide_sort`, `wide_grouped_sum`) are not investigated. Some cost is expected because these paths compare and sort exact values.

The "Benchmark results" section in `DECIMAL_PLAN.md` still compares A with commit B. It does not include the fast path, so it needs updating with the table above.

## Decisions needed

1. Keep the uncommitted fast path in `decimalFromValue`? It fixes the small-decimal regression and passes every check above.
2. Accept the wide-value slowdowns as the cost of exact arithmetic, or investigate `wide_comparison` and `wide_sort` next?
3. Keep the two full-double `AVG` statements in `test/memory/memory_decimal_sum.sql` (lines 9 and 14)? `QUERY_ERATA.md` lists full-double AVG output as intentional, and exact AVG is required by the plan, so the default is to keep them.
4. Keep the `RAW_ENGINE.md` paragraph? The default is to keep it, since it documents a raw limit.

## Not done

- Regression tests from the plan: MIN/MAX on wide values, joins on wide values, raw rejection of wide DECIMAL key and non-key values (marked slow), wide DECIMAL in a GSI key, and ON DUPLICATE KEY UPDATE with wide values on raw.
- Division, DIV and MOD re-probe (plan phase 3b).
- Investigation of the `select_group` and `select_scan/aggregate` slowdowns.
- The `/tmp` copies `dynamosql-A`, `dynamosql-P2` and `dynamosql-B2` are still present. Remove them on request.

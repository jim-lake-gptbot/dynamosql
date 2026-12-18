# Next MySQL parser run

Optimize fresh SQL through [DynamoSQL's astify call](../../apps/dynamosql/src/query.ts) on one Node 24 thread. Target 50 ms for 25,610 calls (1.95 µs/call). The current tree runs about 500 to 510 ms per pass, so the target is roughly 10 times away. Complete the [correctness tasks](BENCH_TODO_STATUS.md) first. Rank changes by **milliseconds saved per mixed pass**.

## 1. Find where the time goes

- [ ] Restore first AST-only restart cause and first Peggy decline reason in [route-report.mts](bench/route-report.mts). The built bundles drop `diag` (`declineWith` ignores it), so these reasons are not recorded now.
- [ ] Time the minor direct-full kinds (DROP, SHOW, DELETE, USE, SET) and the minor Peggy kinds. Their cost is about 45 ms and 31 ms per pass, inferred from group totals, not measured.
- [ ] Add an automated assertion for the route totals (13,579 AST-only, 11,497 full, 534 Peggy on the pre-recovery tree). The check is currently done by hand.

## 2. Stop formatting discarded metadata

- [ ] INSERT list construction: `parseAssignedValue` and `value-column-ref` read `p.columnList`. They need their own state so the lists can be omitted on that path. Keep semantic checks independent. Cover wide and mixed rows, expressions, row aliases, duplicate-key updates and malformed tails.
- [ ] If INSERT still dominates, test deferring `parseRow` lookahead until `DEFAULT` appears, and a literal loop with expression handoff. Measure each step against the post-fix control, with wide INSERTs, UPDATEs, restarted SELECTs, ordinary SELECTs and full `parse` timed separately. Include misses.

## 3. Pick one larger experiment by measured cost

- **Peggy still dominates (about 200 ms per pass before the recovery work, now lower).** Remaining candidates from [peggy-blockers.md](bench-results/peggy-blockers.md), using control-build medians:
  - Derived tables and joins, about 64 ms per pass over 134 calls. Hard. The derived-table alias-list part is done. Reuse `parseUnionChain` where safe.
  - Function and expression forms, about 41 ms per pass. Moderate. `LIKE ... ESCAPE` is done. Remaining: `reserved-word` in function names, JSON_TABLE column types, `row`, `collate`, `char-charset`, `cast-target`.
  - DDL, DML, SET and SHOW forms, about 37 ms per pass. Moderate. Spread over many small reasons.
  - Three CTAS IDs still on Peggy: `ctas_types/json_functions.sql#20`, `ctas_types/new_function_nullability.sql#40`, `ctas_types/operators.sql#96` (COLLATE and MEMBER OF).
- **Scanning dominates (untouched).** AST-only SELECT takes about 99 ms per pass over 13,579 calls. Measure lookahead depth, rewind distances and token lifetimes. Prototype one current token plus one lookahead slot with buffered spill for deeper reads and rewinds. Preserve subquery sharing, exact offsets and lazy lexical errors. Measure spill rate, allocations, retained memory and latency on short, long and invalid SQL.

Apply the [acceptance rules](FAST_PARSER.md#timing) to every candidate. Keep tests and reproducible tooling. Remove inconclusive production changes. Put evidence and rejected ideas in the PR. Delete completed tasks here and leave only actionable work.

# Next MySQL parser run

Work from `fast-parser` at `a8e7335` or its successor. Deliver the fixes, tests and coverage work below in order. Keep optional performance experiments separable. Use the [acceptance checklist](BENCH_TODO_STATUS.md) and [runbook](FAST_PARSER.md). Check the actual tree first, especially the app, which may advance independently.

## 1. Make verification reproducible

- [ ] Fix [nested-lists](difftest/nested-lists.mts). Remove the ignored `compare.F2j3xA/start.mjs` import and `LAST_RUN_DIR.txt` read. Both bad inputs match the committed Peggy reference exactly, including all 150 ordered expectations each. Use that independent reference. Put [fast-hits](difftest/fast-hits.mts) in `difftest:b` as well as quick. Require positive route events for SELECT and CTAS and a fallback control. An empty trace currently passes the absence checks.
- [ ] Fix both directions of the checked comparison as specified in [the checklist](BENCH_TODO_STATUS.md). The real gate fails on the nested edge case and misses a complete reversion of the nested contract.
- [ ] Keep tracked regression inputs read-only during tests. Separate replay from mismatch output across the differential suites. Write bounded examples and total counts under a unique ignored directory, including type diagnostics. Review `b12-001`, `b2-001`, `b2-002`, `b5-001` and `b7-001` against `49f29d1` for overwritten cases. Preserve useful SQL in explicit tests. Prove an induced failure cannot overwrite fixtures or flood the tree.

## 2. Fix scope and inconsistent results

- [ ] The committed [walkColumnRefs](../../apps/dynamosql/src/lib/helpers/ast_helper.ts) still checks `tableList`. The reported app test is absent. Stop at a nested SELECT wrapper before descending. Audit [isSelectSubquery](../../apps/dynamosql/src/lib/expression/evaluate.ts), which checks only for `ast`. Share a cycle-free guard that distinguishes a SELECT from arbitrary payloads. Check callers including [column resolution](../../apps/dynamosql/src/lib/helpers/column_ref_helper.ts). Keep `dependsOnRow` independent. Follow app instructions where in scope. If local instructions restrict work to the parser, report the consumer fix separately and continue all package work.
- [ ] Reproduce the [signed LIKE disagreement](BENCH_TODO_STATUS.md) before extending coverage. Trace the AST-only hit, full metadata decline and [Peggy](pegjs/mysql.pegjs) `like_op_right` literal choice. Fix the signed operand at its source, including forced Peggy. Preserve valid aliases, outer lists, locations and precedence. Do not route the correct tree back to the faulty parser. Test siblings, inner and outer aliases, and forced fallbacks with independent expectations. Revise the stale flat-SELECT comments above `parseSelectAstOnly` and the old snapshot comments as you touch those paths.
- [ ] Close all 32 observed [MySQL type gaps](types/mysql.d.ts) and add the corpus guard check to final verification. Check the emitted nodes before changing types. Fix the producer when it is wrong. Keep runtime, internal types, exported declarations and generated guards aligned.

## 3. Recover more valid statements

- [ ] Repair [peggy-blockers](difftest/peggy-blockers.mts). Accept explicit build, route report and output paths. Verify hashes, manifest order, multiplicity and outcomes. Join release routes by occurrence ID to same-revision source diagnostics. Record first AST-only restart and full decline separately, including token and offset when available. The release report lacks these fields. Do not infer final routes from `tryFast`. Replace fixed 14 µs savings estimates with measured comparisons on fixed IDs.
- [ ] Classify every fallback by feature, later blockers and disposition. Separate supported syntax, legitimate rejection, unsafe ambiguity and missing implementation. Rank recoverable groups by warm release cost. Implement the following batches with focused tests, reordering by measured cost. Report remaining IDs with reasons. Target every supported success, keeping safe Peggy handling for unresolved cases.

| Starting group on this revision | Work to try |
| --- | --- |
| 47 fallback calls containing UNION | Start with all 19 `derived-close` at UNION. Extend [chain parsing](src/mysql-fast/select.ts) to stop at the matching close, carry branch metadata only when needed and leave outer tokens untouched. Then handle parenthesized branches and derived JOIN operands. Test `_next`, `set_op`, grouping, alias scope and branch vs global ORDER/LIMIT. |
| 47 JSON_TABLE occurrences across seven reasons | Extend `parseJsonTable` and column parsing for ON EMPTY/ERROR, nested PATH, types and column sources. Use `select/json_table.sql#1` and `#2` first. Check ordinality, quoted paths, joins and metadata ordering. |
| 60 ALTER occurrences | In [alter.ts](src/mysql-fast/alter.ts) dispatch index/key/constraint actions before column names. Pair MODIFY handling with the [scanner](src/mysql-fast/scanner.ts) change below. Cover defaults, positions and multiple actions. |
| 34 scanner declines including 18 ambiguous words | 16 are MODIFY after table names, two are `div_precision_increment` in SET. Resolve in grammar context. Keep operand continuations such as `1 DIVb` and `a MOD_x` conservative. Never globally relax keyword boundaries. |

Groups overlap. Re-rank named windows, UPDATE JOIN, SET values, INSERT defaults and grouped joins after each batch. Do not special-case fixture text. Run the [lexer and Peggy experiments](FAST_PARSER.md) on the remaining workload.

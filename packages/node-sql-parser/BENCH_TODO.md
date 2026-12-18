# Next MySQL parser run

Make nested MySQL queries carry their AST without `tableList` or `columnList`. Remove the work those snapshots impose on DynamoSQL's [astify call](../../apps/dynamosql/src/query.ts). Deliver the contract change even if its timing is neutral. Measure subsequent optimizations independently.

Use the [runbook](FAST_PARSER.md) to save a control before edits. Follow the [migration tests](BENCH_TODO_STATUS.md) throughout. Keep consumer, contract and optional speed changes reviewable separately.

## 1. Move the query boundary first

- [ ] In [walkColumnRefs](../../apps/dynamosql/src/lib/helpers/ast_helper.ts), replace the `'tableList' in object` stop condition with the existing [isSelectSubquery](../../apps/dynamosql/src/lib/expression/evaluate.ts) check. Audit its callers and any other list checks on this branch. Avoid a runtime import cycle. Leave the behavior of independent traversals such as `dependsOnRow` alone.
- [ ] Test old and new wrappers before changing output. For `SELECT a FROM t WHERE b IN (SELECT c FROM u)` the outer walk sees `a,b` once each, an explicit walk of the inner AST sees `c`. Include a sibling after the subquery and shadowed names. Test actual query execution with the local build.

## 2. Remove snapshots on every MySQL path

- [ ] Split nested query types from the outer `TableColumnAst` in [mysql.d.ts](types/mysql.d.ts). Cover expression unions, `TableExpr.expr`, `With.stmt`, fast internal types and regenerated guards. Keep top-level lists required. Preserve wrapper identity, `ast` and all other fields, including grouping flags. Leave existing bare SELECTs bare.
- [ ] Trace [Peggy](pegjs/mysql.pegjs) from `multiple_stmt` through `set_op_stmt`, CTEs, derived tables and expressions. Build nested wrappers without list snapshots. Keep the public result's final lists and their order, including inner references. Verify fallback, location-enabled and multi-statement results. Keep common fragments compatible with other dialects.
- [ ] In [select.ts](src/mysql-fast/select.ts), remove snapshots in `parseDerivedOperand` and `parseSubqueryOperand`. Migrate `parseJoinDerived`, `leadingDerivedTables` and `collectTables` off `expr.tableList` before removing it. Keep full-parse accumulation private, including aliases and first-seen deduplication. Avoid recursively walking or deleting fields from the finished AST. Update the test comparators in the same change.
- [ ] Verify the new shape and full public lists before broadening acceptance. Freeze this build separately if you need to isolate further speed changes.

## 3. Use the simpler contract to save work

- [ ] Propagate AST-only mode into child SELECTs. Remove the unconditional `!p.collectMeta` exits for supported derived tables and subqueries. Keep alias and lexical validation independent of metadata. Assert no list serialization, parent-list copies, restart or Peggy call on new fast hits. Exercise [CREATE AS SELECT](src/mysql-fast/create.ts) early. Of 1,104 frozen corpus results with nested lists, 696 are CREATE statements.
- [ ] Revisit `subquery-second`, `subquery-derived`, `derived-inner-from` and `subquery-alias` individually. Remove a restriction only when its remaining purpose was snapshot parity. Check sibling and nested queries, joins, invalid tails and alias scope. Keep the full path conservative wherever list order is unresolved. Use actual route changes to select the next group.
- [ ] If time remains, separate [INSERT](src/mysql-fast/insert.ts) validation from list output. `parseAssignedValue` reads newly added qualifiers and `value-column-ref` inspects the list length. Track references at parse time, including repeated ones, row aliases, `VALUES()` and duplicate-key updates. Skip constructing discarded entries at the producer. `tryFastRoute(..., false)` already skips final formatting.

Defer lexer rewrites, token strings, Peggy compiler changes and unrelated grammar coverage until a fresh mixed profile justifies one. Report remaining slow IDs and why they declined. Do not repeat completed NUL, CTAS UNION, derived alias-list or LIKE ESCAPE investigations.

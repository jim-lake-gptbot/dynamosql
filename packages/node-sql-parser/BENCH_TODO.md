# Finish MySQL hint parsing and typed round trips

Start from `0093094` on `fast-parser`. Implement the fixes below in `packages/node-sql-parser/` only. Use the [runbook](FAST_PARSER.md) and fill in the [acceptance checklist](BENCH_TODO_STATUS.md). Keep this round small. Leave merging to the maintainer.

**Types are the corpus gate.** Every valid input and the SQL the package prints for it must parse on both APIs. Validate each statement, every array member and the full `parse()` result with the generated MySQL guards. No historical AST equality, baseline refresh, downstream checks or unrelated rewrites. Use explicit value assertions for the bugs below.

## 1. Keep valid spaced hints on the fast path

In [the shared reader](src/optimizer-hints.js), `openParen` consumes space before `(` only. Four readers immediately expect a token. A valid first hint disappears and triggers fallback. The same hint in the middle silently truncates the list. Peggy inlines this code and loses the same data.

- Make `openParen` skip space, tab, LF and CR after successfully consuming `(`, once, within the bounded comment. Remove only redundant skips. Preserve required separators, literal whitespace, quoting, numeric checks, valid-prefix recovery and the first closing delimiter. Keep one decoder. No whole-query search, per-token check, copying or new work on plain SQL.
- Add the [explicit cases](BENCH_TODO_STATUS.md#hint-regressions) to [structured-hints.spec.ts](test/types/mysql/structured-hints.spec.ts) before fixing the reader. Check MySQL 8.4 and immediate warnings in a scratch database. Distinguish syntax from name resolution and whether the optimizer applies a hint. Record the evidence for ambiguous cases.
- Only the first `/*+ ... */` immediately following a statement or query-block SELECT, INSERT, REPLACE, UPDATE or DELETE, separated by whitespace alone, is eligible. Each nested SELECT has its own window. An intervening token or ordinary, line or version comment closes it. Ignore extra and misplaced terminated hints completely, including malformed bodies. EXPLAIN itself, FOR UPDATE and ON DUPLICATE KEY UPDATE open no window. Preserve unterminated-comment errors.
- Every valid hinted twin of a native query must stay native, including AST-only SELECTs. Keep hint order and owners through genuine fallbacks and sqlify. No second parse or hint-induced restart. Keep the existing CTE, UNION, DML, location, parameter and DELETE regressions.

## 2. Fix quoted partitions without widening the AST

```sql
INSERT INTO t PARTITION (p0) VALUES (1);
INSERT INTO `t` PARTITION(`p0`) VALUES (1);
```

The second form is the formatter's output. It produces an `expr_list` of column references where the first gives `partition: ["p0"]`. This breaks both public guards and adds a spurious column. Stable printed SQL concealed 14 failures per API.

- In [mysql.pegjs](pegjs/mysql.pegjs) fix `insert_partition` for INSERT, REPLACE and LOAD DATA. Reuse the identifier-list logic in `table_partition` or its equivalent. Decode quoted and unquoted names to strings in source order. Remove the permissive `value_item` escape for this production. Preserve the absent-clause result. Keep identifier quoting in sqlify.
- Test the [partition cases](BENCH_TODO_STATUS.md#partition-regressions) on both APIs and builds. Keep the public string-array contract. Reject a mutated expression-list partition through both guards. Do not relax the guards to fit a bad parse.
- In [roundtrip.mjs](bench/roundtrip.mjs) check both APIs before and after printing. Reuse the guard logic in [corpus-types.mts](bench/corpus-types.mts). Keep stable second printing as an additional check. Exit nonzero with fixture ID, API, pass, failing field and SQL. Run with the tsx loader for TypeScript guards.

## 3. Close the remaining verification gaps

- Keep sqlify read-only. [columnToSQL](src/column.js) writes `expr.isDual` and [assignToSQL](src/assign.js) writes `left.keyword` even when undefined. Pass formatting context or use a local shallow copy only where necessary. Preserve output across dialects. Test frozen inputs and repeated printing. In the round-trip and placement checks, compare each input AST with a structured clone using strict deep equality after each print. JSON hides new undefined keys. Remove the `preexistingMutation` exemption.
- In [optimizer-hints.d.ts](src/optimizer-hints.d.ts), alias the public `OptimizerHint`, `OptimizerHintTable` and `OptimizerHintValue` types via type-only imports where needed. Eliminate the duplicate broad `name: string` union. In [strict-types.check.ts](test/types/mysql/strict-types.check.ts) prove the non-null reader element and public hint are mutually assignable and narrow correctly. Reject a wrong strategy, a missing required field and legacy raw args. Keep the shared JS reader self-contained.
- Give the package-local ESLint config the ES2020 globals matching its parser version. Confirm the isolated check in the runbook first. Keep `no-undef` enabled. No build bypasses or dependency changes.
- Finish the [placement and timing checks](FAST_PARSER.md#placement-and-speed) and [installed-package checks](FAST_PARSER.md#installed-package). Report only measured results. Fix failures and rerun the affected checks before marking ready.

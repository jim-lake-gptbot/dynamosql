# Speed up parameterized SQL and EXPLAIN, then fix expression parsing

Implement these changes entirely inside `packages/node-sql-parser/`. Use only this package's code, fixtures, tests and builds. Start with the [measured cases](BENCH_TODO_STATUS.md) and follow the [runbook](FAST_PARSER.md). Deliver parser changes and regression tests. Keep timing and correctness results separate.

## 1. Parse parameter markers on the fast path

- Make all six [marker examples](BENCH_TODO_STATUS.md#parameter-markers) fast on both `astify` and `parse`. Add a token for a bare `?` in [scanner.ts](src/mysql-fast/scanner.ts). Reuse expression parsing for values and handle the narrower LIMIT and OFFSET positions explicitly. Emit the existing `{ type: 'origin', value: '?' }` node. Preserve parameter order, repeated markers, and both LIMIT syntaxes.
- Test multi-row VALUES, IN lists, comparisons, arithmetic, nested queries and mixed marker/literal limits. Quoted text, quoted names and comments containing `?` must retain their meaning. Test illegal identifier positions, adjacent markers, truncated expressions and trailing tokens. Leave ambiguous or unsupported input intact for Peggy. Never substitute literal values into the SQL.
- Measure the marker cases against the same SQL before the change. Check their literal twins and the existing fast fixture subset for scanner regressions.

## 2. Reuse SELECT parsing for EXPLAIN

- Extend [statement dispatch](src/mysql-fast.ts) for plain `EXPLAIN SELECT`. Reuse the existing SELECT reader and build `{ type: 'explain', expr: select }`. Preserve public lists once, aliases, nested queries and the outer terminator. Avoid recursive calls into the public parser. If the child declines, let Peggy parse the original statement once.
- Target the [previously fast children](BENCH_TODO_STATUS.md#explain) on each API (243 for `astify`, 242 for `parse`). Preserve metadata even when that requires fallback. Track additional hits from step 1 separately. Exercise mixed case, comments, UNION, a nested SELECT, trailing garbage, multiple statements and location requests. Keep `EXPLAIN t` and `EXPLAIN t col` on their existing description semantics.
- Add `EXPLAIN FORMAT=JSON SELECT …`, `FORMAT=TREE` and `FORMAT=TRADITIONAL` in the [MySQL grammar](pegjs/mysql.pegjs) and fast path. Use the existing `Explain.format` field, preserve absence on plain EXPLAIN, and emit the format in [sqlify](src/explain.js). Check round trips, a missing child, duplicate FORMAT and unknown formats. Leave ANALYZE and unrelated statement families for another round.

## 3. Fix known expression bugs

- Preserve the difference between a quoted column named `*` and a wildcard through aggregate parsing and serialization. Check every argument of COUNT DISTINCT. Cover the [positive and negative examples](BENCH_TODO_STATUS.md#expression-regressions) in both builds. Keep multiplication and `COUNT(*)` working.
- Preserve numeric-looking user variable names as source text through SET, expression parsing and sqlify. Check leading zeros, names beyond safe integer precision and quoted names. Keep actual numeric literals numeric.
- Run the [80 predicate cases](BENCH_TODO_STATUS.md#expression-regressions). Share an accurate predicate type where the emitted shapes match. Update [declarations](types/mysql.d.ts), regenerate guards and test malformed AST mutations. Require precise narrowing and zero misses on valid results. Never reject valid SQL to satisfy a guard.

Use small AST changes where needed to preserve meaning. Fix shared syntax bugs in both parsers. Keep legacy quirks out of new expectations. Skip broad rewrites, unrelated cleanup and verification tooling projects.

# Faster MySQL SELECT and DDL, broader EXPLAIN and correct expressions

Work exclusively inside `packages/node-sql-parser/`. Implement parser changes and regression tests. Use the [baseline and cases](BENCH_TODO_STATUS.md) and [runbook](FAST_PARSER.md). Measure both public APIs. Keep independent SQL expectations even when both parsers share a bug.

## 1. Move common SELECT forms off Peggy

- Start in [select.ts](src/mysql-fast/select.ts) with locking reads. Handle `FOR UPDATE`, `FOR SHARE`, `LOCK IN SHARE MODE`, `OF` lists, `NOWAIT` and `SKIP LOCKED`. Test LIMIT before locking, repeated clauses for different tables, bad ordering and incomplete suffixes. Preserve clause ownership across parentheses and set operations. Keep unsupported combinations on Peggy.
- In [expressions.ts](src/mysql-fast/expressions.ts), parse comparisons with `ANY`, `SOME` and `ALL` against subqueries. Exercise precedence, correlated references, parameters and empty or incomplete subqueries. Confirm these improvements also reach EXPLAIN.
- Rank remaining SELECT misses by measured time. Start with index hints, CAST targets, MATCH or simple nonrecursive CTEs. Pick the highest-cost tractable family. Keep function handling specific to the supported syntax. Preserve alias scopes, nested ASTs and metadata.

## 2. Share CREATE TABLE and ALTER TABLE parsing

- Start with [CREATE options](src/mysql-fast/create-table.ts) and [ALTER actions](src/mysql-fast/alter.ts). Reuse value readers for ROW_FORMAT, ENGINE, CHARACTER SET / CHARSET and COLLATE where the syntax agrees. Preserve statement-specific AST fields, action order, casing, quoting and optional equals signs.
- Test mixed option lists, ADD or MODIFY alongside options, missing values, malformed commas and unconsumed tails. Follow the next largest measured group into column options or type sizes. Avoid treating arbitrary key/value pairs as valid options.

## 3. Explain complete queries and writes

- Extend [MySQL grammar](pegjs/mysql.pegjs), [fast dispatch](src/mysql-fast.ts) and [serialization](src/explain.js) together. Support EXPLAIN of UNION chains and UPDATE, DELETE, INSERT and REPLACE, plain and with supported FORMAT clauses. Use the existing child readers and serializers. Keep `EXPLAIN t [col]` working.
- Test UNION ALL, branch parentheses versus outer ORDER BY and LIMIT, placeholders, trailing terminators and malformed children. Assert the entire child survives sqlify and reparse. Check `Explain.expr`, top-level lists and location mode. Decline unsupported fast forms once with the original input intact.

## 4. Close the known correctness gaps

- Turn the [28 failures](BENCH_TODO_STATUS.md#expression-cases) into paired positive and negative tests. Keep wildcards out of scalar expressions at the grammar boundary. Preserve valid stars in subqueries and quoted names. Fix both builds where necessary.
- Update [types](types/mysql.d.ts) and regenerate guards. Require malformed JOIN and SET mutations to fail through the public statement guard. Represent parameter markers and quoted stars directly in [internal AST types](src/mysql-fast/ast.ts) and remove the corresponding unsafe casts. Investigate leading-dot variable names independently of legacy output.
- Profile the previously fast group, particularly full `parse`. If column construction is hot, try adding `quoted_star` only for the rare quoted name instead of spreading an empty object on common references. Measure in isolation and revert an inconclusive optimization.

Report measured changes and remaining declines. Keep syntax fixes even when they do not improve timing. Limit changes to parser behavior, speed and the tests needed to prove them.

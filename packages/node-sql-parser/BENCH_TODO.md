# Close the MySQL DELETE regressions

Work only in `packages/node-sql-parser/` on `fast-parser`. Start from the production code at `4a97f05`. The new tests are intentionally red. Run [FAST_PARSER.md](FAST_PARSER.md) and fill in [BENCH_TODO_STATUS.md](BENCH_TODO_STATUS.md).

**Scope is frozen for implementation and review.** Fix every failure in the [967 SQL cases](test/types/mysql/delete-cases.ts), the [runtime checks](test/types/mysql/delete-matrix.spec.ts) and the [strict compile checks](test/types/mysql/strict-types.check.ts) in this round. Preserve all existing tests. No new SQL forms, follow-up discovery rounds, rewritten expectations, weakened checks, skips or fixture refreshes. Once the checklist passes, finish. Keep unrelated ideas out of acceptance.

## 1. Preserve predicates and target identity first

- In [MySQL Peggy](pegjs/mysql.pegjs) and the [native scanner](src/mysql-fast/scanner.ts), distinguish a double dash followed by whitespace or a control character from two minus signs. The input `DELETE FROM a--oops WHERE id=1` must fail. In `WHERE id=1--2 AND id>7`, preserve subtraction of negative two **and** the second comparison. Keep the parameter in the analogous `--?` case. Check the printer for token merging. Keep real comments, conditional comments and quoted text working.
- Match complete tokens. Check the full MySQL identifier continuation class including digits, dollar, underscore and non-ASCII characters, especially at DUAL, DELETE, modifiers, operators and LIMIT. Keep `dual_log`, `1abc` and `quick1x` intact. Splitting `DELETE quick1x FROM quick1x` into QUICK plus target `1x` silently changes the target. Review `isDualPrefix` in [insert.ts](src/mysql-fast/insert.ts) and its DELETE caller. Avoid broad changes to shared dialect rules.
- In `delete_stmt` replace the split modifier slots with one repeatable scan accepting LOW_PRIORITY, QUICK and IGNORE in every tested order. Retain the existing priority and ignore fields. Preserve meaning when canonicalizing repeated modifiers. Never absorb a target as a modifier. Keep HIGH_PRIORITY and DELAYED invalid. Read optimizer hints only in the existing window directly after DELETE, including inside WITH and EXPLAIN. Keep hints on the child statement.
- Preserve ordered names, qualifiers, aliases, source joins and each target's optional wildcard semantics across printing. Check [deleteToSQL](src/delete.js) and shared expression printing. A printed statement must prepare on MySQL, retain meaning and reprint stably without mutating the AST.

## 2. Reject illegal syntax before building the AST

- In `delete_single_from`, `delete_body`, table factors and nested queries, reject variable and parameter placeholders in name slots. Validate the factor before copying partition fields can discard its kind. Cover both sides of USING, later entries, grouped joins, derived tables, UNION, CTEs, EXPLAIN and predicate subqueries. Preserve variables in expressions and quoted identifiers. Validate partition names as identifiers. Reject a string literal such as `PARTITION ('p0')`.
- In [native DELETE](src/mysql-fast/delete.ts) and Peggy, allow one unsigned row count or one parameter only on a true single-table DELETE. Preserve large integer digits. Reject comma and OFFSET forms even with comments, hints, aliases or parameters. No ORDER BY or LIMIT with USING or explicit targets. Keep [SELECT limits](src/mysql-fast/select.ts) valid inside subqueries. A native decline must reach a correct fallback. Both public APIs must throw SyntaxError for syntax negatives.
- Handle the valid TABLE subqueries in derived sources, IN and ANY, VALUES ROW in IN, and the double-quoted character-set literal. Reuse typed query and expression nodes where practical. Every new node needs typed output, generated guard support and a printer. Keep join-level USING distinct from statement-level USING.

## 3. Close declaration and generated guard gaps

Update [mysql.d.ts](types/mysql.d.ts) locally to DELETE. Retain the public variant names and runtime layout. No widening to admit malformed parses.

- Keep one implicit target with `addition: true`. Discriminate the two cases within DeleteSingleTable on `using`. Null allows a single base table with alias and partition, optional ordering and a DELETE-specific limit. Non-null requires a plain target name in `from` with no alias or partition and null ordering and limit. Keep explicit targets and multiple USING targets distinct.
- Exclude illegal target properties structurally, including joins and partitions on explicit names and parentheses and index hints on a single target. Guard real parsed results, then reject the mutations through isDelete, isAST and isTableColumnAst. Avoid relying solely on TypeScript excess-property checks.
- Require exactly one LimitValue and the empty `seperator` on DELETE. Preserve the existing SELECT type. The installed generator handles concrete intersections such as `T[] & { 0: T; length: 1 }` better than tuples. Inspect generated behavior for list length and later elements. Regenerate guards. No manual guard edits, unsafe casts, dependency patches or generic acceptance of extra shapes.

## 4. Finish against the fixed checklist

The corpus gate is public type correctness for both APIs, including printed SQL, arrays and parse wrappers. Historical AST equality and downstream applications are outside scope. Keep existing native routes, hint ownership and restart counts healthy. Prefer local checks over rescanning entire statements. Run the final gates once and report the actual results in the repository.

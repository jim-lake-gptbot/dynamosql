# Finish MySQL DELETE parsing and guards

Work only in `packages/node-sql-parser/` on `fast-parser`. The tests in this branch intentionally fail against the `9838647` parser. Fix the implementation, run [FAST_PARSER.md](FAST_PARSER.md) and fill in [BENCH_TODO_STATUS.md](BENCH_TODO_STATUS.md). Keep this round focused on DELETE.

**The corpus requirement is type correctness.** Every valid input and its printed SQL must parse through both APIs. Check every statement, including arrays, and the complete parse wrapper against the public MySQL guards. Use focused assertions for SQL meaning. No historical AST equality, baseline rewrites or downstream checks.

## 1. Separate target names from table references

Start with [delete-forms.spec.ts](test/types/mysql/delete-forms.spec.ts). Confirm new cases with a local MySQL 8.4 instance using the [runbook](FAST_PARSER.md#mysql-84). Follow the [MySQL 8.4 DELETE syntax](https://dev.mysql.com/doc/refman/8.4/en/delete.html). Fix [delete_stmt](pegjs/mysql.pegjs) and check [native DELETE](src/mysql-fast/delete.ts) for the same behavior.

| Form | Allowed after DELETE and its modifiers | Key restriction |
| --- | --- | --- |
| Single | FROM table, optional alias, partition, WHERE, ORDER BY, LIMIT | One named table. No derived table as target. |
| Explicit targets | target list FROM table references, optional WHERE | No statement-level USING, ORDER BY or LIMIT. |
| USING | FROM target list USING table references, optional WHERE | No ORDER BY or LIMIT even with one target. |

- Use a dedicated nonempty target-name list in each multi-table form. Accept an optional `.*` on each name independently, including aliases. Preserve names, order and qualifiers. Never turn the suffix into a column or confuse a target with a source. Canonical printing may omit the suffix.
- Keep full table references on the source side, including parenthesized joins, derived tables and join-level `USING (id)`. Preserve the valid single-table alias and PARTITION order. Do not change the generic join grammar to forbid invalid DELETE targets.
- Reject the hybrid `DELETE a FROM a USING b`, unquoted DUAL as a DELETE source in either list, and parenthesized target lists. Keep quoted identifiers and DUAL inside a SELECT subquery valid. A malformed target must raise a syntax error before iteration. The current `t.forEach` can receive a group object.
- Preserve existing hint ownership directly after DELETE, parameters, locations, CTEs and the native route for existing fast statements. No broad lexer or optimizer-hint changes. Check [deleteToSQL](src/delete.js) and make the smallest necessary printer changes. Preserve the source form, target identity and joins through reparse without mutating the AST.

## 2. Make the three DELETE shapes disjoint

Update [mysql.d.ts](types/mysql.d.ts), regenerate guards and run [strict-types.check.ts](test/types/mysql/strict-types.check.ts). Model meaningful output. Fix invalid SQL acceptance in the parser before changing the types.

- Preserve the existing representation. One implicit target has `addition: true`, also used for one target with USING. Explicit pre-FROM targets omit that flag and have `using: null`. Multiple targets before USING have `table: null`, target names in `from` and a required source in `using`. Syntax restrictions depend on the SQL form, even when two forms share a target shape.
- Require nonempty lists where present. Preserve source group objects. Explicit targets must exclude `addition`, including false. Keep this refinement local to DELETE. Verify each real output matches exactly one variant. Reject invalid mutations through `isDelete`, `isAST` and `isTableColumnAst`.
- Verify generated behavior for both the first and later elements. The installed ts-auto-guard tuple generator checks positions individually. Test two and three targets as well as a corrupt second one before relying on a rest tuple. No hand-edited guards, casts, broad catch-all types, skipped tests or changes to installed dependencies.

## 3. Verify and report

Keep the failing examples and existing positive coverage. Add focused cases for qualified names, a three-target list, valid nested DUAL, quoted identifiers and any further fixes. Confirm the regular and standalone builds, strict checks, corpus, round trips, placements and routes. Record the actual counts and any unresolved failure. Leave merging to the maintainer.

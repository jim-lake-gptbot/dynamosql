# Parser TODO

Mismatches between node-sql-parser (MySQL grammar) and MySQL 8.4. Each form was checked against MySQL 8.4.11. A wrong AST type in `types/mysql.d.ts` is a parser gap.

- Types: `ExpressionValue` (types/mysql.d.ts:468) includes `TableColumnAst`, which has no `type` discriminant, so `expr.type` cannot narrow a `Column.expr` union (`ExpressionValue | ExtractFunc | Star | FulltextSearch | Assign`).
- `CREATE TABLE ... INSERT_METHOD=LAST` (and `UNION=(...)`) is a parse error. MySQL 8.4 accepts both table options.

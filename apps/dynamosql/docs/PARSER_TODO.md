# Parser TODO

Mismatches between node-sql-parser (MySQL grammar) and MySQL 8.4. Each form was checked against MySQL 8.4.11. A wrong AST type in `types/mysql.d.ts` is a parser gap.

- `DATETIME(7)`: node-sql-parser rejects the fractional precision (ER_PARSE_ERROR, "Expected ... [0-6] but \"7\" found"). MySQL 8.4 returns ER_TOO_BIG_PRECISION.
- `BLOB(M)` such as `c BLOB(10)`: node-sql-parser rejects the `(` after `BLOB`. MySQL 8.4 accepts it and picks the smallest BLOB type that fits M.
- `CHAR BYTE`: node-sql-parser rejects it. MySQL 8.4 accepts it as `BINARY`.
- Deprecated column attributes `CHAR(2) BINARY`, `CHAR(2) ASCII`, `CHAR(2) UNICODE`: node-sql-parser rejects them. MySQL 8.4 accepts them.
- `SET autocommit = on` (bare `ON`) and `SET autocommit = off` (bare `OFF`): node-sql-parser rejects bare `ON` (ER_PARSE_ERROR), and parses bare `OFF` as a column reference. MySQL 8.4 accepts both.

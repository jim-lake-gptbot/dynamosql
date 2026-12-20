# MySQL gaps

Scenarios where DynamoSQL does not match MySQL 8.4. Each entry gives the query, the MySQL result, and the DynamoSQL result.

Matching MySQL is not a goal for illegal statements. Parse errors (`ER_PARSE_ERROR`) and other errors for invalid statements, such as `ER_CANT_REOPEN_TABLE`, are not hard requirements. Entries about those errors are kept only as reference and are not targets to fix. Valid MySQL syntax that DynamoSQL rejects, and valid queries that return different results, are gaps. Only features marked as supported in `../../SQL_GRAMMAR.md` or `../../FUNCTIONS.md` are listed here.

## `CREATE TABLE ... SELECT` interrupted after the table is created

Query: `CREATE TABLE t2 AS SELECT * FROM t1`, interrupted by a query timeout, an aborted client signal, or a session release while rows are being copied.

MySQL: the statement is atomic. The error is returned and `t2` does not exist.

DynamoSQL: the error (`ER_QUERY_TIMEOUT` or `ER_QUERY_INTERRUPTED`) is returned, and `t2` remains, holding the rows copied before the interrupt.

## Raw INSERT of a JSON object whose key contains an apostrophe

Query: `INSERT INTO _dynamodb.foo (id, other) VALUES ('a', '{"it''s": 1}')`

MySQL: the row is inserted.

DynamoSQL: the statement fails with `ER_DUP_ENTRY`.

## Raw INSERT of a JSON object with a boolean member

Query: `INSERT INTO _dynamodb.foo (id, other) VALUES ('a', '{"b": true}')`, then `SELECT JSON_TYPE(other->'$.b') FROM _dynamodb.foo WHERE id = 'a'`

MySQL: `BOOLEAN`.

DynamoSQL: `STRING`. The member is stored as the string `"true"`.

## Raw UPDATE of a primary key column

Query: `UPDATE _dynamodb.foo SET id = 'b' WHERE id = 'a'`

MySQL: the row's key changes to `'b'`.

DynamoSQL: the statement fails with `ER_NO` (`Transaction cancelled ... [ValidationError]`).

## JSON column compared with BETWEEN quoted strings

Query: `SELECT CAST('"x"' AS JSON) BETWEEN '"a"' AND '"z"'`, and the same with bounds `'a'` and `'z'`.

MySQL: `1` for the quoted bounds, `0` for the unquoted bounds. MySQL compares the JSON text.

DynamoSQL: `0` for the quoted bounds, `1` for the unquoted bounds. DynamoSQL compares the unquoted string.

## Raw INSERT of the JSON text `null`

Query: `INSERT INTO _dynamodb.foo (id, other) VALUES ('a', 'null')`, then `SELECT JSON_TYPE(other) FROM _dynamodb.foo WHERE id = 'a'`

MySQL: `NULL` (a JSON null).

DynamoSQL: `STRING`. The value is stored as the string `null`.

## Raw WHERE with a boolean literal operand of AND

Query: `SELECT id FROM _dynamodb.foo WHERE other = 4 AND true`

MySQL: rows where `other = 4`.

DynamoSQL: fails with `The arguments to AND/OR must be Expressions`.

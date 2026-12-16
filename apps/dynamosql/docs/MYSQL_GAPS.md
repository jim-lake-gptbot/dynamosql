# MySQL gaps

Scenarios where DynamoSQL does not match MySQL 8.4. Each entry gives the query, the MySQL result, and the DynamoSQL result.

Matching MySQL is not a goal for illegal statements. Parse errors (`ER_PARSE_ERROR`) and other errors for invalid statements, such as `ER_CANT_REOPEN_TABLE`, are not hard requirements. Entries about those errors are kept only as reference and are not targets to fix. Valid MySQL syntax that DynamoSQL rejects, and valid queries that return different results, are gaps. Only features marked as supported in `../../SQL_GRAMMAR.md` or `../../FUNCTIONS.md` are listed here.

## `CREATE TABLE ... SELECT` interrupted after the table is created

Query: `CREATE TABLE t2 AS SELECT * FROM t1`, interrupted by a query timeout, an aborted client signal, or a session release while rows are being copied.

MySQL: the statement is atomic. The error is returned and `t2` does not exist.

DynamoSQL: the error (`ER_QUERY_TIMEOUT` or `ER_QUERY_INTERRUPTED`) is returned, and `t2` remains, holding the rows copied before the interrupt.

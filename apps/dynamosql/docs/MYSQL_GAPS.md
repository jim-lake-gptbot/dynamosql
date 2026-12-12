# MySQL gaps

Scenarios where DynamoSQL does not match MySQL 8.4. Each entry gives the query, the MySQL result, and the DynamoSQL result.

Matching MySQL is not a goal for illegal statements. Parse errors (`ER_PARSE_ERROR`) and other errors for invalid statements, such as `ER_CANT_REOPEN_TABLE`, are not hard requirements. Entries about those errors are kept only as reference and are not targets to fix. Valid MySQL syntax that DynamoSQL rejects, and valid queries that return different results, are gaps. Only features marked as supported in `../../SQL_GRAMMAR.md` or `../../FUNCTIONS.md` are listed here.

## INSERT of an invalid date string into DATE/DATETIME in strict mode

- `CREATE TABLE t (a DATETIME, d DATE) ENGINE=MEMORY; INSERT INTO t (a, d) VALUES ('notadate', 'nope');` in strict mode: MySQL fails with `ER_TRUNCATED_WRONG_VALUE` (1292). DynamoSQL succeeds and stores NULL in both columns. The same conversion is used for column defaults, so `CREATE TABLE t (a DATETIME DEFAULT 'notadate')` succeeds with a NULL default where MySQL fails with `ER_INVALID_DEFAULT` (1067).

## Clock functions round the statement time instead of truncating it

- `SET TIMESTAMP=1700000100.987654; SELECT NOW() AS n0, NOW(2) AS n2, CURTIME() AS t0, UTC_TIMESTAMP(1) AS u1;`: MySQL returns `2023-11-14 22:15:00`, `2023-11-14 22:15:00.98`, `22:15:00`, `2023-11-14 22:15:00.9`. DynamoSQL returns `2023-11-14 22:15:01`, `2023-11-14 22:15:00.99`, `22:15:01`, `2023-11-14 22:15:01.0`. MySQL truncates the clock to the requested precision. The same rounding happens on the real clock, without `SET TIMESTAMP`. Column `DEFAULT CURRENT_TIMESTAMP(n)` and `ON UPDATE CURRENT_TIMESTAMP(n)` values already truncate and match MySQL.

## DEFAULT(col) inside INSERT VALUES

- `CREATE TEMPORARY TABLE t (a INT DEFAULT 5, b INT); INSERT INTO t (a, b) VALUES (1, DEFAULT(a));`: MySQL stores `b = 5`. DynamoSQL fails with `ER_BAD_FIELD_ERROR` (1054), because the `INSERT` value list has no column scope for `DEFAULT(col)`. With an expression default, MySQL fails with `ER_DEFAULT_AS_VAL_GENERATED` (3773), and DynamoSQL fails with 1054. `SELECT DEFAULT(col) FROM t` works on both.

## Omitted NOT NULL column with no default in non-strict mode

- `SET SESSION sql_mode = ''; CREATE TEMPORARY TABLE ns (id INT PRIMARY KEY, i INT NOT NULL, s VARCHAR(5) NOT NULL, d DATETIME NOT NULL); INSERT INTO ns (id) VALUES (1);`: MySQL stores `i = 0`, `s = ''`, `d = '0000-00-00 00:00:00'`. DynamoSQL fails with `ER_NO_DEFAULT_FOR_FIELD` (1364), as in strict mode.
- In the same mode, `INSERT INTO ns (..., dd) VALUES (..., 'bad')` into a `DATE NOT NULL` column stores `0000-00-00` in MySQL and NULL in DynamoSQL.

# MySQL gaps

Scenarios where DynamoSQL does not match MySQL 8.4. Each entry gives the query, the MySQL result, and the DynamoSQL result.

Matching MySQL is not a goal for illegal statements. Parse errors (`ER_PARSE_ERROR`) and other errors for invalid statements, such as `ER_CANT_REOPEN_TABLE`, are not hard requirements. Entries about those errors are kept only as reference and are not targets to fix. Valid MySQL syntax that DynamoSQL rejects, and valid queries that return different results, are gaps. Only features marked as supported in `../../SQL_GRAMMAR.md` or `../../FUNCTIONS.md` are listed here.

## A chained SET item reads NULL for a zero date stored in the same statement

With `sql_mode` cleared, an invalid calendar date assigned to a `DATE`, `DATETIME`, or `TIMESTAMP` column becomes the zero date, as in MySQL, but a later assignment item in the same statement that reads that column sees `NULL` instead of the stored zero date. A valid date assigned in the same statement is read back correctly. This affects memory-engine tables (`TEMPORARY` and `ENGINE=MEMORY`) in `UPDATE` and in `INSERT ... ON DUPLICATE KEY UPDATE`. On `ENGINE=mvcc` tables the difference also covers the stored value: mvcc does not store zero dates, so the invalid date is stored as `NULL` and both columns read `NULL`. Under a strict `sql_mode` the statement fails with `ER_TRUNCATED_WRONG_VALUE` (1292) on both engines.

- Table `g` (memory engine, `id INT PRIMARY KEY, d DATE, s VARCHAR(30)`) holding row `(1, '2020-01-01', 'a')`: `UPDATE g SET d = '2020-02-31', s = d WHERE id = 1; SELECT CAST(d AS CHAR) AS cd, s FROM g;` MySQL returns `cd = '0000-00-00'`, `s = '0000-00-00'`. DynamoSQL returns `cd = '0000-00-00'`, `s = NULL`.
- Same statement, reading the column through an expression, `SET d = '2020-02-31', s = CONCAT('[', d, ']')`: MySQL returns `s = '[0000-00-00]'`. DynamoSQL returns `s = NULL`.
- Same shape in the update clause: `INSERT INTO g VALUES (1, '2020-05-05', 'x') ON DUPLICATE KEY UPDATE d = '2020-02-31', s = CONCAT('[', d, ']'); SELECT CAST(d AS CHAR) AS cd, s FROM g;` MySQL returns `cd = '0000-00-00'`, `s = '[0000-00-00]'`. DynamoSQL returns `cd = '0000-00-00'`, `s = NULL`.
- `ENGINE=mvcc` table with a `d DATE` column and a string column `s`: `UPDATE t SET d = '2020-02-31', s = d;` MySQL stores and returns `d = '0000-00-00'`, `s = '0000-00-00'`. DynamoSQL stores and returns `d = NULL`, `s = NULL`.

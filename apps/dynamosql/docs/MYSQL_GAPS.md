# MySQL gaps

Scenarios where DynamoSQL does not match MySQL 8.4. Each entry gives the query, the MySQL result, and the DynamoSQL result.

Matching MySQL is not a goal for illegal statements. Parse errors (`ER_PARSE_ERROR`) and other errors for invalid statements, such as `ER_CANT_REOPEN_TABLE`, are not hard requirements. Entries about those errors are kept only as reference and are not targets to fix. Valid MySQL syntax that DynamoSQL rejects, and valid queries that return different results, are gaps. Only features marked as supported in `../../SQL_GRAMMAR.md` or `../../FUNCTIONS.md` are listed here.

## MVCC cannot store zero dates

With `sql_mode` cleared, MySQL turns an invalid calendar date assigned to a `DATE`, `DATETIME`, or `TIMESTAMP` column into the zero date. Memory-engine tables (`TEMPORARY` and `ENGINE=MEMORY`) match MySQL, including later assignment items in the same statement that read the column. `ENGINE=mvcc` does not store zero dates: the invalid date is stored as `NULL`, and a later item reading the column also sees `NULL`.

- `ENGINE=mvcc` table with a `d DATE` column and a string column `s`: `UPDATE t SET d = '2020-02-31', s = d;` MySQL stores and returns `d = '0000-00-00'`, `s = '0000-00-00'`. DynamoSQL stores and returns `d = NULL`, `s = NULL`.

## A zero date in a memory-engine temporal primary key fails with an internal error

The memory engine keeps a zero date as the text `'0000-00-00'`, but its primary-key encoder calls `toNumber()` on a temporal object, so a zero date in a `DATE`, `DATETIME` or `TIMESTAMP` primary key raises an internal error instead of storing the row. The value only reaches storage when `sql_mode` excludes `NO_ZERO_DATE`, which DynamoSQL does not implement.

- With `sql_mode` cleared, table `g` (`TEMPORARY` or `ENGINE=MEMORY`, `d DATE PRIMARY KEY, s VARCHAR(20)`): `INSERT INTO g VALUES ('2020-02-31', 'a'); SELECT CAST(d AS CHAR) AS cd, s FROM g; SELECT s FROM g WHERE d = '0000-00-00';` MySQL stores `d = '0000-00-00'` and returns `cd = '0000-00-00', s = 'a'` and `s = 'a'`. DynamoSQL fails the `INSERT` with `TypeError: values[0].toNumber is not a function`.

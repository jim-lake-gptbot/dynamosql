# SQL grammar support

Every SQL syntax form that MySQL 8.4 documents, with the DynamoSQL status of each form. Functions and operator semantics are in `FUNCTIONS.md`.

How each row is marked:

- ✅ The feature is supported
- ❌ The feature is not supported.

Source: MySQL 8.4 Reference Manual, chapter 15 (SQL statements), chapter 11 (language structure), and chapter 13 (data types).

## SELECT

### Query shape and modifiers

| Feature                                                   | Supported | Notes                     |
| :-------------------------------------------------------- | :-------: | ------------------------- |
| `SELECT` without `FROM`                                   |    ✅     |                           |
| `FROM DUAL`                                               |    ✅     |                           |
| `SELECT ALL`                                              |    ❌     |                           |
| `SELECT DISTINCT`                                         |    ✅     |                           |
| `SELECT DISTINCTROW`                                      |    ❌     |                           |
| `HIGH_PRIORITY` modifier                                  |    ❌     |                           |
| `STRAIGHT_JOIN` modifier                                  |    ❌     |                           |
| `SQL_SMALL_RESULT`, `SQL_BIG_RESULT`, `SQL_BUFFER_RESULT` |    ❌     |                           |
| `SQL_NO_CACHE` (deprecated, no effect)                    |    ❌     | Deprecated.               |
| `SQL_CALC_FOUND_ROWS` (deprecated)                        |    ❌     | Deprecated.               |
| Several modifiers in one `SELECT`                         |    ❌     |                           |
| Optimizer hints `SELECT /*+ ... */`                       |    ❌     |                           |
| `EXPLAIN SELECT`                                          |    ❌     | See DESCRIBE and EXPLAIN. |

### Select list and aliases

| Feature                                             | Supported | Notes                   |
| :-------------------------------------------------- | :-------: | ----------------------- |
| `SELECT *`                                          |    ✅     |                         |
| `SELECT t.*`                                        |    ✅     |                         |
| `db.t.*` qualified star                             |    ✅     |                         |
| Expression in select list                           |    ✅     |                         |
| `SELECT *` followed by expressions (`*, expr AS a`) |    ✅     |                         |
| `SELECT t.*` mixed with expressions                 |    ✅     |                         |
| Column alias with `AS`                              |    ✅     |                         |
| Column alias without `AS`                           |    ✅     |                         |
| Backtick-quoted alias                               |    ✅     |                         |
| Single-quoted or string alias (`expr AS 'alias'`)   |    ❌     |                         |
| User variable in select list (`@var`)               |    ✅     |                         |
| Scalar subquery in select list                      |    ✅     | Independent subqueries. |

### INTO clause

| Feature                                                 | Supported | Notes                                                         |
| :------------------------------------------------------ | :-------: | ------------------------------------------------------------- |
| `INTO @var [, @var] ...`                                |    ✅     | (`ER_TOO_MANY_ROWS`, `ER_WRONG_NUMBER_OF_COLUMNS_IN_SELECT`). |
| `INTO OUTFILE 'file' [CHARACTER SET cs] EXPORT_OPTIONS` |    ❌     |                                                               |
| `INTO DUMPFILE 'file'`                                  |    ❌     |                                                               |
| `EXPORT_OPTIONS`: `FIELDS`/`COLUMNS` `TERMINATED BY`    |    ❌     |                                                               |
| `EXPORT_OPTIONS`: `[OPTIONALLY] ENCLOSED BY`            |    ❌     |                                                               |
| `EXPORT_OPTIONS`: `ESCAPED BY`                          |    ❌     |                                                               |
| `EXPORT_OPTIONS`: `LINES STARTING BY`                   |    ❌     |                                                               |
| `EXPORT_OPTIONS`: `LINES TERMINATED BY`                 |    ❌     |                                                               |
| `INTO` before `FROM` (deprecated position)              |    ❌     |                                                               |

### FROM and table references

| Feature                                                                                                    | Supported | Notes |
| :--------------------------------------------------------------------------------------------------------- | :-------: | ----- |
| Base table, database-qualified (`db.table`)                                                                |    ✅     |       |
| Base table, unqualified after `USE`                                                                        |    ✅     |       |
| Table alias with `AS`                                                                                      |    ✅     |       |
| Table alias without `AS`                                                                                   |    ✅     |       |
| `PARTITION (p1, ...)` selection on a table                                                                 |    ❌     |       |
| Index hint `USE INDEX`, `USE KEY` (`FOR JOIN`, `FOR ORDER BY`, `FOR GROUP BY`)                             |    ❌     |       |
| Index hint `IGNORE INDEX`, `IGNORE KEY`                                                                    |    ❌     |       |
| Index hint `FORCE INDEX`, `FORCE KEY`                                                                      |    ❌     |       |
| Several index hints on one table                                                                           |    ❌     |       |
| Parenthesized table reference group `( table_references )`, leftmost or as an `INNER`/`CROSS JOIN` operand |    ✅     |       |
| Parenthesized table reference group as a `LEFT`/`RIGHT` join operand                                       |    ✅     |       |
| Parenthesized table reference group joined with `LEFT`/`RIGHT`/`NATURAL` and `USING` or `NATURAL`          |    ✅     |       |
| ODBC escape `{ OJ table_reference join_type ... }`                                                         |    ✅     |       |

### Joins

| Feature                                                        | Supported | Notes                            |
| :------------------------------------------------------------- | :-------: | -------------------------------- |
| Comma join, `FROM a, b` with a `WHERE` condition               |    ✅     |                                  |
| Comma join with no condition (cross product)                   |    ✅     | (`FROM foo, bar ORDER BY ...`)   |
| `JOIN ... ON` (no keyword before `JOIN`)                       |    ✅     |                                  |
| `INNER JOIN ... ON`                                            |    ✅     |                                  |
| `INNER JOIN ... USING (...)`                                   |    ✅     |                                  |
| `LEFT [OUTER] JOIN ... ON`                                     |    ✅     |                                  |
| `LEFT [OUTER] JOIN ... USING (...)`                            |    ✅     |                                  |
| `RIGHT [OUTER] JOIN ... ON`                                    |    ✅     |                                  |
| `RIGHT [OUTER] JOIN ... USING (...)`                           |    ✅     |                                  |
| `CROSS JOIN ... ON` or `... USING` (with `CROSS JOIN` keyword) |    ✅     |                                  |
| `NATURAL [INNER] JOIN`                                         |    ✅     |                                  |
| `NATURAL LEFT [OUTER] JOIN`                                    |    ✅     |                                  |
| `NATURAL RIGHT [OUTER] JOIN`                                   |    ✅     |                                  |
| `STRAIGHT_JOIN` between tables                                 |    ✅     |                                  |
| Join ON with several conditions                                |    ✅     |                                  |
| Join ON with an expression (`CAST`)                            |    ✅     |                                  |
| Join of three or more tables                                   |    ✅     |                                  |
| Self join with aliases                                         |    ✅     |                                  |
| Join with a derived table                                      |    ✅     |                                  |
| Join ON with a subquery                                        |    ✅     |                                  |
| Join with a `LATERAL` derived table (any join type)            |    ✅     | with qualified outer references. |

### Derived tables and LATERAL

| Feature                                                      | Supported | Notes                             |
| :----------------------------------------------------------- | :-------: | --------------------------------- |
| Derived table `(SELECT ...) [AS] alias` in `FROM`            |    ✅     |                                   |
| Nested derived tables                                        |    ✅     |                                   |
| `ORDER BY` and `LIMIT` inside a derived table                |    ✅     |                                   |
| Derived table from `SELECT` with no `FROM`                   |    ✅     | (`SELECT 1 AS id`)                |
| Derived table with column alias list `(SELECT ...) s (a, b)` |    ✅     |                                   |
| `LATERAL (SELECT ...) alias`                                 |    ✅     | (qualified outer refs)            |
| `JSON_TABLE(...) AS alias` in `FROM`                         |    ✅     | Independent `JSON_TABLE` sources. |
| `FROM (TABLE t)` or `FROM (VALUES ROW(...))`                 |    ❌     |                                   |

### WHERE

| Feature                                                    | Supported | Notes               |
| :--------------------------------------------------------- | :-------: | ------------------- |
| Comparison operators `=`, `!=`, `<>`, `<`, `<=`, `>`, `>=` |    ✅     |                     |
| `AND`, `OR`, `XOR`, `NOT`, `!`, parentheses                |    ✅     |                     |
| `IS [NOT] NULL`                                            |    ✅     |                     |
| `IS [NOT] TRUE`, `IS [NOT] FALSE`                          |    ✅     |                     |
| `IS [NOT] UNKNOWN`                                         |    ❌     |                     |
| NULL-safe equal `<=>`                                      |    ✅     |                     |
| `IN (value_list)`                                          |    ✅     |                     |
| `NOT IN (value_list)`                                      |    ✅     |                     |
| `IN (subquery)` and `NOT IN (subquery)`                    |    ✅     |                     |
| `BETWEEN ... AND ...`                                      |    ✅     |                     |
| `NOT BETWEEN ... AND ...`                                  |    ✅     |                     |
| `LIKE` pattern                                             |    ✅     |                     |
| `LIKE` with a column or expression pattern                 |    ✅     |                     |
| `NOT LIKE` pattern                                         |    ✅     |                     |
| `LIKE ... ESCAPE 'c'`                                      |    ✅     |                     |
| `REGEXP` / `RLIKE` / `NOT REGEXP`                          |    ❌     | See `FUNCTIONS.md`. |
| `SOUNDS LIKE`                                              |    ❌     |                     |
| `MEMBER OF (json_array)`                                   |    ✅     |                     |
| `MATCH (cols) AGAINST (expr [modifier])`                   |    ❌     |                     |
| `CASE` expression in `WHERE`                               |    ✅     |                     |
| Row constructor comparison `(a, b) = (c, d)`               |    ✅     |                     |
| Row comparison with a row subquery `(a, b) = (SELECT ...)` |    ❌     |                     |
| Placeholder `?`                                            |    ❌     |                     |

### GROUP BY, HAVING, and WINDOW

| Feature                                                                                                | Supported | Notes                                                                                                                                                                             |
| :----------------------------------------------------------------------------------------------------- | :-------: | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GROUP BY` column, expression, or position                                                             |    ✅     |                                                                                                                                                                                   |
| `GROUP BY` select-list alias                                                                           |    ✅     |                                                                                                                                                                                   |
| `GROUP BY ... WITH ROLLUP`                                                                             |    ❌     |                                                                                                                                                                                   |
| `GROUP BY ROLLUP (...)` function form                                                                  |    ❌     |                                                                                                                                                                                   |
| `HAVING` with an aggregate                                                                             |    ✅     |                                                                                                                                                                                   |
| `HAVING` with a select-list alias                                                                      |    ✅     |                                                                                                                                                                                   |
| `HAVING` without `GROUP BY`                                                                            |    ✅     |                                                                                                                                                                                   |
| `HAVING` with a scalar subquery                                                                        |    ✅     |                                                                                                                                                                                   |
| Aggregate functions, `COUNT(DISTINCT ...)`                                                             |    ✅     |                                                                                                                                                                                   |
| `WINDOW name AS (window_spec)` clause                                                                  |    ✅     |                                                                                                                                                                                   |
| `OVER ()` on an aggregate function (`SUM`, `COUNT`, `AVG`, `MIN`, `MAX`)                               |    ✅     |                                                                                                                                                                                   |
| `OVER window_name` on a function                                                                       |    ✅     |                                                                                                                                                                                   |
| `PARTITION BY` inside a window spec                                                                    |    ✅     |                                                                                                                                                                                   |
| `ORDER BY` inside a window spec                                                                        |    ✅     |                                                                                                                                                                                   |
| Frame clause `ROWS` / `RANGE` with `BETWEEN ... AND ...`                                               |    ❌     |                                                                                                                                                                                   |
| Frame bounds `UNBOUNDED PRECEDING`, `N PRECEDING`, `CURRENT ROW`, `N FOLLOWING`, `UNBOUNDED FOLLOWING` |    ❌     |                                                                                                                                                                                   |
| Window functions (`ROW_NUMBER`, `LAG`, `LEAD`, and others)                                             |    ✅     | `ROW_NUMBER`, `RANK`, `DENSE_RANK`, `PERCENT_RANK`, `CUME_DIST`, `NTILE`, `LAG`, and `LEAD` are listed in `FUNCTIONS.md`. `OVER ()` on `SUM`, `COUNT`, `MIN`, `MAX` is supported. |

### ORDER BY and LIMIT

| Feature                                 | Supported | Notes |
| :-------------------------------------- | :-------: | ----- |
| `ORDER BY` column, with `ASC` or `DESC` |    ✅     |       |
| `ORDER BY` several columns              |    ✅     |       |
| `ORDER BY` position                     |    ✅     |       |
| `ORDER BY` select-list alias            |    ✅     |       |
| `ORDER BY` expression                   |    ✅     |       |
| `ORDER BY ... COLLATE`                  |    ✅     |       |
| `ORDER BY ... WITH ROLLUP`              |    ❌     |       |
| `LIMIT row_count`                       |    ✅     |       |
| `LIMIT row_count OFFSET offset`         |    ✅     |       |
| `LIMIT offset, row_count`               |    ✅     |       |
| `ORDER BY ... LIMIT` in a derived table |    ✅     |       |
| Placeholders in `LIMIT ?`               |    ❌     |       |

### Locking reads

| Feature                            | Supported | Notes |
| :--------------------------------- | :-------: | ----- |
| `FOR UPDATE`                       |    ✅     | Memory engine; `test/lock/row_lock.test.ts`, `test/memory/memory_locking_read.sql` |
| `FOR UPDATE OF tbl`                |    ✅     | Memory engine; `test/lock/row_lock.test.ts`, `test/memory/memory_locking_read.sql` |
| `FOR SHARE` and `FOR SHARE OF tbl` |    ✅     | Memory engine; `test/lock/row_lock.test.ts`, `test/memory/memory_locking_read.sql` |
| `LOCK IN SHARE MODE`               |    ✅     | Memory engine; `test/memory/memory_locking_read.sql` |
| `NOWAIT`                           |    ✅     | Memory engine; `test/lock/row_lock.test.ts`, `test/memory/memory_locking_read.sql` |
| `SKIP LOCKED`                      |    ✅     | Memory engine; `test/lock/row_lock.test.ts`, `test/memory/memory_locking_read.sql` |

### Set operators

| Feature                                                            | Supported | Notes                                                  |
| :----------------------------------------------------------------- | :-------: | ------------------------------------------------------ |
| `UNION [DISTINCT]`                                                 |    ✅     | Outer `ORDER BY` and `LIMIT` apply to the whole union. |
| `UNION ALL`                                                        |    ✅     |                                                        |
| `INTERSECT [ALL \| DISTINCT]`                                      |    ❌     |                                                        |
| `EXCEPT [ALL \| DISTINCT]`                                         |    ❌     |                                                        |
| Parenthesized query term `( query_expression [ORDER BY] [LIMIT] )` |    ✅     |                                                        |
| Parenthesized query term with `INTO`                               |    ❌     |                                                        |
| `ORDER BY` or `LIMIT` after a set operator                         |    ✅     | `ORDER BY` takes result column names or positions.     |

### Common table expressions

| Feature                                                   | Supported | Notes |
| :-------------------------------------------------------- | :-------: | ----- |
| `WITH cte AS (SELECT ...) SELECT ...`                     |    ❌     |       |
| `WITH cte (col_list) AS (...)`                            |    ❌     |       |
| `WITH cte1 AS (...), cte2 AS (...)` (several)             |    ❌     |       |
| `WITH RECURSIVE`                                          |    ❌     |       |
| `WITH ... UPDATE` / `WITH ... DELETE` / `WITH ... INSERT` |    ❌     |       |

### Subqueries

Subqueries are independent (no reference to the outer query) or dependent (correlated, referencing an outer table).

| Feature                                                                                      | Supported | Notes                               |
| :------------------------------------------------------------------------------------------- | :-------: | ----------------------------------- |
| Independent scalar subquery in `WHERE`, compared with an operator                            |    ✅     | Must return one row and one column. |
| Independent scalar subquery as an operand of arithmetic or `OR` in `WHERE`                   |    ✅     |                                     |
| Independent scalar subquery in `HAVING`                                                      |    ✅     |                                     |
| Independent scalar subquery in `UPDATE ... WHERE`                                            |    ✅     |                                     |
| Independent scalar subquery in `DELETE ... WHERE`                                            |    ✅     |                                     |
| Independent scalar subquery in `SET @var = (SELECT ...)`                                     |    ✅     |                                     |
| Subquery returning more than one row (error)                                                 |    ✅     | Error `ER_SUBQUERY_NO_1_ROW`.       |
| Independent scalar subquery as the whole `WHERE` condition                                   |    ❌     |                                     |
| Independent scalar subquery in `ORDER BY` or `GROUP BY`                                      |    ❌     |                                     |
| Independent scalar subquery in `INSERT ... VALUES`                                           |    ✅     | Error `ER_SUBQUERY_NO_1_ROW`.       |
| Independent scalar subquery in `UPDATE ... SET`                                              |    ✅     |                                     |
| Independent scalar subquery in select list                                                   |    ✅     | Error `ER_SUBQUERY_NO_1_ROW`.       |
| Column subquery, `expr [NOT] IN (SELECT ...)`                                                |    ✅     |                                     |
| Row subquery, `(a, b) [NOT] IN (SELECT ...)`                                                 |    ❌     |                                     |
| Row subquery, `(a, b) = (SELECT ...)`, `ROW(a, b) = (SELECT ...)`, `(a, b) <=> (SELECT ...)` |    ❌     |                                     |
| `EXISTS (SELECT ...)`                                                                        |    ✅     |                                     |
| `NOT EXISTS (SELECT ...)`                                                                    |    ✅     |                                     |
| `expr op ANY (SELECT ...)` and `expr op SOME (SELECT ...)`                                   |    ❌     |                                     |
| `expr op ALL (SELECT ...)`                                                                   |    ❌     |                                     |
| `expr = ANY (TABLE t)`, `expr = ALL (VALUES ROW(...))` forms                                 |    ❌     |                                     |
| Dependent (correlated) scalar subquery in `WHERE`                                            |    ❌     |                                     |
| Dependent (correlated) subquery in select list                                               |    ❌     |                                     |
| Dependent (correlated) `EXISTS` subquery                                                     |    ❌     |                                     |
| Dependent derived table in `FROM` (`LATERAL`)                                                |    ✅     | (qualified outer refs)              |
| Subquery nested inside a subquery (scalar)                                                   |    ❌     |                                     |
| Subquery nested inside a derived table                                                       |    ✅     |                                     |

### TABLE and VALUES statements

| Feature                                                   | Supported | Notes |
| :-------------------------------------------------------- | :-------: | ----- |
| `TABLE tbl_name [ORDER BY col] [LIMIT n [OFFSET m]]`      |    ❌     |       |
| `TABLE tbl_name INTO OUTFILE / DUMPFILE / @var`           |    ❌     |       |
| `VALUES ROW(...), ROW(...) [ORDER BY column_N] [LIMIT n]` |    ❌     |       |

## UPDATE

| Feature                                                     | Supported | Notes                                           |
| :---------------------------------------------------------- | :-------: | ----------------------------------------------- |
| `UPDATE t SET col = value WHERE ...`                        |    ✅     |                                                 |
| Several columns in `SET`                                    |    ✅     |                                                 |
| `SET` to `NULL`                                             |    ✅     |                                                 |
| `SET` with an expression on the same column                 |    ✅     |                                                 |
| `SET` with a function call                                  |    ✅     |                                                 |
| `SET col = DEFAULT`                                         |    ✅     | Memory engine.                                  |
| Changing a primary key value                                |    ✅     | Memory engine.                                  |
| `UPDATE changing a primary key column`                      |    ✅     | MVCC engine; `test/mvcc_select/mvcc_boot_multi_update.sql`. |
| `UPDATE` without `WHERE`                                    |    ❌     |                                                 |
| `UPDATE IGNORE`                                             |    ✅     |                                                 |
| `UPDATE LOW_PRIORITY`                                       |    ❌     |                                                 |
| `UPDATE ... ORDER BY`                                       |    ❌     |                                                 |
| `UPDATE ... ORDER BY ... LIMIT n`                           |    ✅     |                                                 |
| Multi-table update with `JOIN ... USING (...)`              |    ✅     | MVCC engine; `test/mvcc_select/mvcc_boot_multi_update.sql`. |
| Multi-table update with `JOIN ... ON`                       |    ✅     | MVCC engine; `test/mvcc_select/mvcc_boot_multi_update.sql`. |
| Multi-table update with a derived table as a join source    |    ✅     | MVCC engine; `test/mvcc_select/mvcc_boot_multi_update.sql`. |
| Comma multi-table update, `UPDATE a, b SET ...`             |    ✅     | MVCC engine; `test/mvcc_select/mvcc_boot_multi_update.sql`. |
| Derived table as the update target, `UPDATE (SELECT ...) s` |    ❌     |                                                 |
| `WITH cte UPDATE ...`                                       |    ❌     |                                                 |
| Subquery in `WHERE`                                         |    ✅     | Scalar subqueries. See Subqueries under SELECT. |

## INSERT

| Feature                                                               | Supported | Notes          |
| :-------------------------------------------------------------------- | :-------: | -------------- |
| `INSERT INTO t (cols) VALUES (...)`                                   |    ✅     |                |
| `INSERT ... VALUE (...)` (singular keyword)                           |    ❌     |                |
| Several rows in `VALUES`                                              |    ✅     |                |
| Column list in any order                                              |    ✅     |                |
| Partial column list (other columns take their default)                |    ✅     |                |
| `VALUES` without a column list                                        |    ✅     | Memory engine. |
| `INSERT INTO t () VALUES ()`                                          |    ✅     | Memory engine. |
| `INSERT INTO t VALUES ()`                                             |    ✅     | Memory engine. |
| Column references to earlier columns in `INSERT ... VALUES` / `SET`   |    ✅     | Memory engine. |
| `DEFAULT` as a value                                                  |    ✅     |                |
| `VALUES ROW(...)` row constructor form                                |    ✅     |                |
| `INSERT ... TABLE tbl_name`                                           |    ❌     |                |
| `INSERT INTO t SET col = value, ...`                                  |    ✅     |                |
| `INSERT ... SELECT`                                                   |    ✅     |                |
| `INSERT ... SELECT` with a column list                                |    ✅     |                |
| `INSERT IGNORE`                                                       |    ✅     |                |
| `INSERT LOW_PRIORITY`, `INSERT HIGH_PRIORITY`                         |    ❌     |                |
| `INSERT DELAYED` (accepted and ignored in 8.4)                        |    ❌     | Deprecated.    |
| `INSERT ... PARTITION (p1, ...)`                                      |    ❌     |                |
| `INSERT ... ON DUPLICATE KEY UPDATE`                                  |    ✅     |                |
| `ON DUPLICATE KEY UPDATE` with `INSERT ... SET`                       |    ✅     |                |
| `ON DUPLICATE KEY UPDATE` with `INSERT ... SELECT`                    |    ✅     |                |
| `VALUES(col)` inside `ON DUPLICATE KEY UPDATE`                        |    ✅     |                |
| `ON DUPLICATE KEY UPDATE` changing a primary key                      |    ✅     | Memory engine. |
| Row alias `AS new_row [(col_alias, ...)]` in `VALUES` and `SET` forms |    ✅     |                |
| `ON DUPLICATE KEY UPDATE` referencing a row alias                     |    ✅     |                |

## REPLACE

| Feature                                                | Supported | Notes       |
| :----------------------------------------------------- | :-------: | ----------- |
| `REPLACE INTO t (cols) VALUES (...)`                   |    ✅     |             |
| `REPLACE INTO t SET col = value, ...`                  |    ✅     |             |
| `REPLACE ... SELECT`                                   |    ✅     |             |
| `REPLACE ... TABLE tbl_name`                           |    ❌     |             |
| `REPLACE ... VALUES ROW(...)`                          |    ✅     |             |
| `REPLACE LOW_PRIORITY`, `REPLACE DELAYED` (deprecated) |    ❌     | Deprecated. |
| `REPLACE ... PARTITION (p1, ...)`                      |    ❌     |             |

## DELETE

| Feature                                                          | Supported | Notes              |
| :--------------------------------------------------------------- | :-------: | ------------------ |
| `DELETE FROM t WHERE ...`                                        |    ✅     |                    |
| `DELETE FROM t` without `WHERE`                                  |    ✅     |                    |
| Complex `WHERE` (`OR`, `AND`, `IS NULL`)                         |    ✅     |                    |
| Subquery in `WHERE`                                              |    ✅     | Scalar subqueries. |
| `DELETE FROM t AS alias`                                         |    ✅     |                    |
| `DELETE ... PARTITION (p1, ...)`                                 |    ❌     |                    |
| `DELETE ... ORDER BY`                                            |    ❌     |                    |
| `DELETE ... ORDER BY ... LIMIT n`                                |    ✅     |                    |
| `DELETE IGNORE`                                                  |    ❌     |                    |
| `DELETE LOW_PRIORITY`, `DELETE QUICK`                            |    ❌     |                    |
| Multi-table `DELETE t1[.*] FROM table_references ...`            |    ✅     | Mvcc tables.       |
| Multi-table `DELETE ... USING table_references ...`              |    ❌     |                    |
| `WITH cte DELETE ...`                                            |    ❌     |                    |

## USE

| Feature                             | Supported | Notes |
| :---------------------------------- | :-------: | ----- |
| `USE db_name`                       |    ✅     |       |
| Unqualified table names after `USE` |    ✅     |       |

## CREATE

### CREATE DATABASE and CREATE SCHEMA

| Feature                                       | Supported | Notes |
| :-------------------------------------------- | :-------: | ----- |
| `CREATE DATABASE db_name`                     |    ✅     |       |
| `CREATE DATABASE IF NOT EXISTS db_name`       |    ✅     |       |
| `CREATE DATABASE ... COLLATE`                 |    ✅     |       |
| `CREATE DATABASE ... [DEFAULT] CHARACTER SET` |    ✅     |       |
| `CREATE DATABASE ... [DEFAULT] ENCRYPTION`    |    ❌     |       |
| `CREATE SCHEMA` (synonym of `DATABASE`)       |    ✅     |       |

### CREATE TABLE

| Feature                                                                                                                                                                                                                                                                                                                                                | Supported | Notes                      |
| :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------: | -------------------------- |
| `CREATE TABLE t (column_definitions)`                                                                                                                                                                                                                                                                                                                  |    ✅     |                            |
| `CREATE TABLE IF NOT EXISTS`                                                                                                                                                                                                                                                                                                                           |    ✅     |                            |
| `CREATE TEMPORARY TABLE`                                                                                                                                                                                                                                                                                                                               |    ✅     |                            |
| Inline `PRIMARY KEY` on a column                                                                                                                                                                                                                                                                                                                       |    ✅     |                            |
| Table constraint `PRIMARY KEY (a, b)`                                                                                                                                                                                                                                                                                                                  |    ✅     |                            |
| `UNIQUE [KEY]` column attribute                                                                                                                                                                                                                                                                                                                        |    ✅     | Accepted and not enforced. | Memory tables only. DynamoDB tables return `unsupported`. |
| `UNIQUE KEY` / `UNIQUE INDEX` table constraint                                                                                                                                                                                                                                                                                                         |    ✅     |                            | Memory tables only. DynamoDB tables return `unsupported`. |
| `INDEX` / `KEY` table constraint (`[index_name] [index_type] (key_part, ...)`)                                                                                                                                                                                                                                                                         |    ❌     |                            |
| `FULLTEXT` / `SPATIAL` index table constraint                                                                                                                                                                                                                                                                                                          |    ❌     |                            |
| `CONSTRAINT [symbol] PRIMARY KEY` / `CONSTRAINT [symbol] UNIQUE`                                                                                                                                                                                                                                                                                       |    ✅     |                            | Memory tables only. DynamoDB tables return `unsupported`. |
| `FOREIGN KEY (cols) REFERENCES tbl (cols)` table constraint                                                                                                                                                                                                                                                                                            |    ❌     |                            |
| `REFERENCES tbl (cols)` inline column reference                                                                                                                                                                                                                                                                                                        |    ❌     |                            |
| `MATCH FULL` / `MATCH PARTIAL` / `MATCH SIMPLE` in a reference                                                                                                                                                                                                                                                                                         |    ❌     |                            |
| `ON DELETE` / `ON UPDATE` reference option (`RESTRICT`, `CASCADE`, `SET NULL`, `NO ACTION`, `SET DEFAULT`)                                                                                                                                                                                                                                             |    ❌     |                            |
| `[CONSTRAINT [symbol]] CHECK (expr) [[NOT] ENFORCED]`                                                                                                                                                                                                                                                                                                  |    ❌     |                            |
| `COLLATE` column attribute                                                                                                                                                                                                                                                                                                                             |    ✅     |                            |
| `CHARACTER SET` column attribute                                                                                                                                                                                                                                                                                                                       |    ✅     |                            |
| `CHARSET` column attribute (synonym)                                                                                                                                                                                                                                                                                                                   |    ❌     |                            |
| `COLUMN_FORMAT {FIXED \| DYNAMIC \| DEFAULT}`                                                                                                                                                                                                                                                                                                          |    ❌     |                            |
| `ENGINE_ATTRIBUTE` and `SECONDARY_ENGINE_ATTRIBUTE` column attributes                                                                                                                                                                                                                                                                                  |    ❌     |                            |
| `STORAGE {DISK \| MEMORY}` column attribute                                                                                                                                                                                                                                                                                                            |    ❌     |                            |
| `NOT NULL` / `NULL` column attributes                                                                                                                                                                                                                                                                                                                  |    ❌     |                            |
| `DEFAULT literal` column attribute                                                                                                                                                                                                                                                                                                                     |    ✅     | Memory engine.             |
| `DEFAULT (expr)` column attribute                                                                                                                                                                                                                                                                                                                      |    ✅     | Memory engine.             |
| `VISIBLE` / `INVISIBLE` column attribute                                                                                                                                                                                                                                                                                                               |    ❌     |                            |
| `AUTO_INCREMENT` column attribute                                                                                                                                                                                                                                                                                                                      |    ✅     |                            |
| `COMMENT 'string'` column attribute                                                                                                                                                                                                                                                                                                                    |    ❌     |                            |
| `SRID n` column attribute                                                                                                                                                                                                                                                                                                                              |    ❌     |                            |
| `ON UPDATE CURRENT_TIMESTAMP[(fsp)]` column attribute                                                                                                                                                                                                                                                                                                  |    ✅     | Memory engine.             |
| `ON UPDATE NOW[(fsp)]`, `LOCALTIME[(fsp)]`, `LOCALTIMESTAMP[(fsp)]` column attributes                                                                                                                                                                                                                                                                  |    ✅     | Memory engine.             |
| Generated column `[GENERATED ALWAYS] AS (expr) [VIRTUAL \| STORED]`                                                                                                                                                                                                                                                                                    |    ❌     |                            |
| Table option `ENGINE = MEMORY`                                                                                                                                                                                                                                                                                                                         |    ✅     |                            |
| Table option `ENGINE = RAW`                                                                                                                                                                                                                                                                                                                            |    ❌     |                            |
| Table option `ENGINE = other_engine`                                                                                                                                                                                                                                                                                                                   |    ❌     |                            |
| Table option `AUTO_INCREMENT = n`                                                                                                                                                                                                                                                                                                                      |    ✅     |                            |
| Table option `AUTOEXTEND_SIZE`, `AVG_ROW_LENGTH`, `CHECKSUM`, `COMPRESSION`, `CONNECTION`, `DELAY_KEY_WRITE`, `ENCRYPTION`, `ENGINE_ATTRIBUTE`, `INSERT_METHOD`, `KEY_BLOCK_SIZE`, `MAX_ROWS`, `MIN_ROWS`, `PACK_KEYS`, `PASSWORD`, `ROW_FORMAT`, `SECONDARY_ENGINE_ATTRIBUTE`, `STATS_AUTO_RECALC`, `STATS_PERSISTENT`, `STATS_SAMPLE_PAGES`, `UNION` |    ❌     |                            |
| Table option `[DEFAULT] CHARACTER SET`                                                                                                                                                                                                                                                                                                                 |    ✅     |                            |
| Table option `[DEFAULT] COLLATE`                                                                                                                                                                                                                                                                                                                       |    ✅     |                            |
| Table option `COMMENT 'string'`                                                                                                                                                                                                                                                                                                                        |    ✅     | Memory engine.             |
| Table option `TABLESPACE name [STORAGE {DISK \| MEMORY}]`                                                                                                                                                                                                                                                                                              |    ❌     |                            |
| Table option `DATA DIRECTORY` / `INDEX DIRECTORY`                                                                                                                                                                                                                                                                                                      |    ❌     |                            |
| Table option `START TRANSACTION`                                                                                                                                                                                                                                                                                                                       |    ❌     |                            |
| Table option `IGNORE` / `REPLACE` with `AS query`                                                                                                                                                                                                                                                                                                      |    ❌     |                            |
| `CREATE TABLE ... AS SELECT` (CTAS), with or without column definitions                                                                                                                                                                                                                                                                                |    ✅     |                            |
| CTAS with `WHERE`, expressions, or `JOIN`                                                                                                                                                                                                                                                                                                              |    ✅     |                            |
| `CREATE TABLE ... (LIKE other_tbl)` or `CREATE TABLE ... LIKE other_tbl`                                                                                                                                                                                                                                                                               |    ❌     |                            |
| `PARTITION BY HASH / LINEAR HASH / KEY / LINEAR KEY / RANGE / LIST`, `PARTITIONS n`, subpartitions                                                                                                                                                                                                                                                     |    ❌     |                            |

### Column data types (CREATE TABLE and ALTER TABLE)

| Type                                                                                                                 | Supported | Notes                                            |
| :------------------------------------------------------------------------------------------------------------------- | :-------: | ------------------------------------------------ |
| `INT [UNSIGNED]`                                                                                                     |    ✅     |                                                  |
| `INTEGER`                                                                                                            |    ✅     |                                                  |
| `VARCHAR(M) [CHARACTER SET cs] [COLLATE co]`                                                                         |    ✅     |                                                  |
| `BOOLEAN`                                                                                                            |    ✅     |                                                  |
| `BOOL`                                                                                                               |    ✅     |                                                  |
| `JSON`                                                                                                               |    ✅     |                                                  |
| `TINYINT`, `SMALLINT`, `MEDIUMINT`, `BIGINT` (with `UNSIGNED`)                                                       |    ✅     | `BIGINT UNSIGNED`. Memory engine.                |
| Integer display width `(M)` on any integer type (`INT(M)`, `TINYINT(M)`, `SMALLINT(M)`, `MEDIUMINT(M)`, `BIGINT(M)`) |    ❌     | DEPRECATED, not supported                        |
| `ZEROFILL` on any numeric type                                                                                       |    ❌     | DEPRECATED, not supported                        |
| `SERIAL` and `SERIAL DEFAULT VALUE`                                                                                  |    ✅     |                                                  |
| `DECIMAL(M,D)`, `DEC`, `NUMERIC`, `FIXED`                                                                            |    ✅     | Memory engine.                                   |
| `FLOAT[(p)]`, `DOUBLE`, `DOUBLE PRECISION`, `REAL`                                                                   |    ✅     |                                                  |
| `FLOAT(M,D)`, `DOUBLE(M,D)` (deprecated; M and D are ignored)                                                        |    ❌     | DEPRECATED, WONT FIX                             |
| `BIT(M)`                                                                                                             |    ✅     | Memory engine.                                   |
| `DATE`, `TIME[(fsp)]`, `DATETIME[(fsp)]`, `TIMESTAMP[(fsp)]`, `YEAR`                                                 |    ✅     | `DATE`, `TIME(3)`, `DATETIME(6)`. Memory engine. |
| `DEFAULT CURRENT_TIMESTAMP[(fsp)]` on `DATETIME` and `TIMESTAMP`                                                     |    ✅     | Memory engine.                                   |
| `DEFAULT NOW[(fsp)]`, `LOCALTIME[(fsp)]`, `LOCALTIMESTAMP[(fsp)]` column attributes                                  |    ✅     | Memory engine.                                   |
| `CHAR(M)`, `CHARACTER(M)`, `NCHAR(M)`, `NATIONAL CHAR(M)`                                                            |    ✅     | `CHAR(3)`. Memory engine.                        |
| `CHAR BYTE`                                                                                                          |    ❌     |                                                  |
| `CHARACTER VARYING(M)`, `NVARCHAR(M)`, `NATIONAL VARCHAR(M)`                                                         |    ✅     | Memory engine.                                   |
| `BINARY(M)`, `VARBINARY(M)`                                                                                          |    ✅     | `VARBINARY(8)`. Memory engine.                   |
| `TINYBLOB`, `BLOB`, `MEDIUMBLOB`, `LONGBLOB`                                                                         |    ✅     |                                                  |
| `TINYTEXT`, `TEXT[(M)]`, `MEDIUMTEXT`, `LONGTEXT`, `LONG [VARCHAR]`                                                  |    ✅     |                                                  |
| `ENUM('v', ...)`, `SET('v', ...)`                                                                                    |    ✅     | Memory engine.                                   |
| `GEOMETRY`, `POINT`, `LINESTRING`, `POLYGON`, `MULTIPOINT`, `MULTILINESTRING`, `MULTIPOLYGON`, `GEOMETRYCOLLECTION`  |    ❌     |                                                  |
| Deprecated column attributes `BINARY`, `ASCII`, `UNICODE`                                                            |    ❌     | Deprecated.                                      |

### CREATE INDEX

| Feature                                                                                                                            | Supported | Notes |
| :--------------------------------------------------------------------------------------------------------------------------------- | :-------: | ----- |
| `CREATE INDEX name ON tbl (key_part, ...)`                                                                                         |    ✅     |       | Memory tables only. Non-unique, BTREE by default. DynamoDB tables create a GSI and ignore `USING`. |
| `CREATE UNIQUE INDEX`                                                                                                              |    ✅     |       | Memory tables only. DynamoDB tables return `unsupported`.                                          |
| `CREATE FULLTEXT INDEX`                                                                                                            |    ❌     |       |
| `CREATE SPATIAL INDEX`                                                                                                             |    ❌     |       |
| Key part `col(length)` (prefix index)                                                                                              |    ❌     |       |
| Key part `(expr)` (functional index)                                                                                               |    ❌     |       |
| Key part `(CAST json_expr AS type ARRAY)` (multi-valued index)                                                                     |    ❌     |       |
| Key part sort order `ASC` / `DESC`                                                                                                 |    ❌     |       |
| Index type `USING {BTREE \| HASH}` on `CREATE INDEX` and `CREATE UNIQUE INDEX`                                                     |    ✅     |       | Memory tables only. Unique indexes default to HASH, non-unique to BTREE.                           |
| Index options `KEY_BLOCK_SIZE`, `WITH PARSER`, `COMMENT`, `VISIBLE`, `INVISIBLE`, `ENGINE_ATTRIBUTE`, `SECONDARY_ENGINE_ATTRIBUTE` |    ❌     |       |
| `ALGORITHM = {DEFAULT \| INPLACE \| COPY}` and `LOCK = ...` on index creation                                                      |    ❌     |       |

### CREATE VIEW

| Feature                                         | Supported | Notes |
| :---------------------------------------------- | :-------: | ----- |
| `CREATE VIEW v AS SELECT ...`                   |    ❌     |       |
| `CREATE OR REPLACE VIEW`                        |    ❌     |       |
| `ALGORITHM = {UNDEFINED \| MERGE \| TEMPTABLE}` |    ❌     |       |
| `DEFINER = user`                                |    ❌     |       |
| `SQL SECURITY {DEFINER \| INVOKER}`             |    ❌     |       |
| View column list `v (col, ...)`                 |    ❌     |       |
| `WITH [CASCADED \| LOCAL] CHECK OPTION`         |    ❌     |       |

### CREATE TRIGGER

| Feature                                                                                       | Supported | Notes |
| :-------------------------------------------------------------------------------------------- | :-------: | ----- |
| `CREATE TRIGGER name {BEFORE \| AFTER} {INSERT \| UPDATE \| DELETE} ON tbl FOR EACH ROW body` |    ❌     |       |
| `IF NOT EXISTS` on a trigger                                                                  |    ❌     |       |
| `DEFINER = user` on a trigger                                                                 |    ❌     |       |
| `FOLLOWS other_trigger` / `PRECEDES other_trigger`                                            |    ❌     |       |
| `OLD.col` and `NEW.col` references                                                            |    ❌     |       |

### CREATE PROCEDURE and CREATE FUNCTION (stored)

| Feature                                                                                                                                                                        | Supported | Notes |
| :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------: | ----- |
| `CREATE PROCEDURE name (params) routine_body`                                                                                                                                  |    ❌     |       |
| Parameter directions `IN`, `OUT`, `INOUT`                                                                                                                                      |    ❌     |       |
| Routine characteristics `COMMENT`, `LANGUAGE SQL`, `[NOT] DETERMINISTIC`, `CONTAINS SQL`, `NO SQL`, `READS SQL DATA`, `MODIFIES SQL DATA`, `SQL SECURITY {DEFINER \| INVOKER}` |    ❌     |       |
| `CREATE FUNCTION name (params) RETURNS type routine_body`                                                                                                                      |    ❌     |       |
| Routine body `BEGIN ... END` or single statement or `RETURN expr`                                                                                                              |    ❌     |       |
| `IF NOT EXISTS` on a routine                                                                                                                                                   |    ❌     |       |
| `CREATE AGGREGATE FUNCTION name RETURNS type SONAME 'lib'` (loadable function)                                                                                                 |    ❌     |       |
| `CREATE FUNCTION name RETURNS type SONAME 'lib'` (loadable function)                                                                                                           |    ❌     |       |

### CREATE EVENT

| Feature                                                                   | Supported | Notes       |
| :------------------------------------------------------------------------ | :-------: | ----------- |
| `CREATE EVENT name ON SCHEDULE AT timestamp [+ INTERVAL n unit]`          |    ❌     |             |
| `CREATE EVENT name ON SCHEDULE EVERY n unit [STARTS ...] [ENDS ...]`      |    ❌     |             |
| `ON COMPLETION [NOT] PRESERVE`                                            |    ❌     |             |
| `ENABLE`, `DISABLE`, `DISABLE ON REPLICA` (`DISABLE ON SLAVE` deprecated) |    ❌     | Deprecated. |
| `COMMENT 'string'` on an event                                            |    ❌     |             |
| `DO event_body`                                                           |    ❌     |             |
| `IF NOT EXISTS` and `DEFINER = user` on an event                          |    ❌     |             |

### CREATE USER and CREATE ROLE

| Feature                                                                                                                                               | Supported | Notes |
| :---------------------------------------------------------------------------------------------------------------------------------------------------- | :-------: | ----- |
| `CREATE USER [IF NOT EXISTS] user [auth_option] ...`                                                                                                  |    ❌     |       |
| Authentication options `IDENTIFIED BY`, `IDENTIFIED BY RANDOM PASSWORD`, `IDENTIFIED WITH plugin [BY \| AS]`, `INITIAL AUTHENTICATION IDENTIFIED ...` |    ❌     |       |
| Multi-factor `AND 2fa_auth_option`, `AND 3fa_auth_option`                                                                                             |    ❌     |       |
| `DEFAULT ROLE role [, role] ...`                                                                                                                      |    ❌     |       |
| TLS options `REQUIRE NONE`, `SSL`, `X509`, `CIPHER`, `ISSUER`, `SUBJECT`, `AND`                                                                       |    ❌     |       |
| Resource options `WITH MAX_QUERIES_PER_HOUR`, `MAX_UPDATES_PER_HOUR`, `MAX_CONNECTIONS_PER_HOUR`, `MAX_USER_CONNECTIONS`                              |    ❌     |       |
| Password options `PASSWORD EXPIRE [DEFAULT \| NEVER \| INTERVAL n DAY]`, `PASSWORD HISTORY`, `PASSWORD REUSE INTERVAL`, `PASSWORD REQUIRE CURRENT`    |    ❌     |       |
| `FAILED_LOGIN_ATTEMPTS n`, `PASSWORD_LOCK_TIME {n \| UNBOUNDED}`                                                                                      |    ❌     |       |
| `ACCOUNT LOCK` / `ACCOUNT UNLOCK`                                                                                                                     |    ❌     |       |
| `COMMENT 'string'` / `ATTRIBUTE 'json'` on an account                                                                                                 |    ❌     |       |
| `CREATE ROLE [IF NOT EXISTS] role [, role] ...`                                                                                                       |    ❌     |       |

### CREATE SERVER, TABLESPACE, LOGFILE GROUP, RESOURCE GROUP, SPATIAL REFERENCE SYSTEM

| Feature                                                                                                                                                                                                                               | Supported | Notes |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------: | ----- |
| `CREATE SERVER name FOREIGN DATA WRAPPER w OPTIONS (...)`                                                                                                                                                                             |    ❌     |       |
| `CREATE [UNDO] TABLESPACE name` with `ADD DATAFILE`, `FILE_BLOCK_SIZE`, `AUTOEXTEND_SIZE`, `ENCRYPTION`, `USE LOGFILE GROUP`, `EXTENT_SIZE`, `INITIAL_SIZE`, `MAX_SIZE`, `NODEGROUP`, `WAIT`, `COMMENT`, `ENGINE`, `ENGINE_ATTRIBUTE` |    ❌     |       |
| `CREATE LOGFILE GROUP name ADD UNDOFILE 'f' ... ENGINE = NDB`                                                                                                                                                                         |    ❌     |       |
| `CREATE RESOURCE GROUP name TYPE = {SYSTEM \| USER} [VCPU = ...] [THREAD_PRIORITY = n] [ENABLE \| DISABLE]`                                                                                                                           |    ❌     |       |
| `CREATE [OR REPLACE] SPATIAL REFERENCE SYSTEM [IF NOT EXISTS] srid NAME ... DEFINITION ... ORGANIZATION ... IDENTIFIED BY ... [DESCRIPTION ...]`                                                                                      |    ❌     |       |

## DROP

| Feature                                                   | Supported | Notes |
| :-------------------------------------------------------- | :-------: | ----- |
| `DROP DATABASE db_name`                                   |    ✅     |       |
| `DROP DATABASE IF EXISTS db_name`                         |    ✅     |       |
| `DROP SCHEMA db_name` (synonym)                           |    ✅     |       |
| `DROP TABLE t`                                            |    ✅     |       |
| `DROP TABLE IF EXISTS t`                                  |    ✅     |       |
| `DROP TEMPORARY TABLE t`                                  |    ✅     |       |
| `DROP [TEMPORARY] TABLE [IF EXISTS] t1, t2, ...`          |    ✅     | Tables may be in different databases and engines. `test/join/join_right_raw.sql`, `test/raw_only/insert_select_raw_only.sql`, `test/memory/memory_ctas.sql`, `test/mvcc/mvcc_ddl.sql`, `test/mvcc/mvcc.test.ts`. |
| `DROP TABLE ... RESTRICT \| CASCADE`                      |    ❌     |       |
| `DROP INDEX name ON tbl [ALGORITHM ...] [LOCK ...]`       |    ✅     |       | Memory tables only. DynamoDB tables return `unsupported`. |
| `DROP INDEX PRIMARY ON tbl`                               |    ❌     |       |
| `DROP VIEW [IF EXISTS] v [, v] ... [RESTRICT \| CASCADE]` |    ❌     |       |
| `DROP TRIGGER [IF EXISTS] [db.]name`                      |    ❌     |       |
| `DROP PROCEDURE [IF EXISTS] name`                         |    ❌     |       |
| `DROP FUNCTION [IF EXISTS] name` (stored and loadable)    |    ❌     |       |
| `DROP EVENT [IF EXISTS] name`                             |    ❌     |       |
| `DROP USER [IF EXISTS] user [, user] ...`                 |    ❌     |       |
| `DROP ROLE [IF EXISTS] role [, role] ...`                 |    ❌     |       |
| `DROP SERVER [IF EXISTS] name`                            |    ❌     |       |
| `DROP [UNDO] TABLESPACE name`                             |    ❌     |       |
| `DROP LOGFILE GROUP name ENGINE = engine`                 |    ❌     |       |
| `DROP RESOURCE GROUP name [FORCE]`                        |    ❌     |       |
| `DROP SPATIAL REFERENCE SYSTEM [IF EXISTS] srid`          |    ❌     |       |

## ALTER

### ALTER TABLE

| Feature                                                                                                                                                                                                                                                                                                   | Supported | Notes                                                           |
| :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------: | --------------------------------------------------------------- |
| `ALTER TABLE t ADD [COLUMN] col definition`                                                                                                                                                                                                                                                               |    ✅     | Memory and raw tables.                                          |
| `ALTER TABLE t ADD [COLUMN] col definition` on an mvcc table     |    ❌     |                    |
| `ADD COLUMN` with `FIRST` or `AFTER col`                                                                                                                                                                                                                                                                  |    ✅     | Memory tables.                                                  |
| `ADD [COLUMN] (col def, ...)` several columns in one list                                                                                                                                                                                                                                                 |    ✅     | Memory tables.                                                  |
| Several alter operations in one `ALTER TABLE`                                                                                                                                                                                                                                                             |    ✅     | Memory tables apply all of them or none.                        |
| `ADD {INDEX \| KEY}`                                                                                                                                                                                                                                                                                      |    ✅     | Memory tables. DynamoDB tables create a global secondary index. |
| `ADD [CONSTRAINT] UNIQUE`                                                                                                                                                                                                                                                                                 |    ✅     | Memory tables.                                                  |
| `ADD [CONSTRAINT] PRIMARY KEY`                                                                                                                                                                                                                                                                            |    ✅     | Memory tables.                                                  |
| `ADD {FULLTEXT \| SPATIAL}`, `ADD [CONSTRAINT] FOREIGN KEY`, `ADD [CONSTRAINT] CHECK (expr) [[NOT] ENFORCED]`                                                                                                                                                                                             |    ❌     |                                                                 |
| `DROP [COLUMN] col`                                                                                                                                                                                                                                                                                       |    ✅     | Memory tables.                                                  |
| `DROP {INDEX \| KEY} name`                                                                                                                                                                                                                                                                                |    ✅     | Memory tables and DynamoDB tables.                              |
| `DROP PRIMARY KEY`                                                                                                                                                                                                                                                                                        |    ✅     | Memory tables.                                                  |
| `DROP FOREIGN KEY fk`, `DROP CHECK name`, `DROP CONSTRAINT name`                                                                                                                                                                                                                                          |    ❌     |                                                                 |
| `ALTER [COLUMN] col SET DEFAULT {literal \| (expr)}`, `ALTER [COLUMN] col DROP DEFAULT`                                                                                                                                                                                                                   |    ✅     | Memory tables.                                                  |
| `ALTER [COLUMN] col SET {VISIBLE \| INVISIBLE}`                                                                                                                                                                                                                                                           |    ❌     |                                                                 |
| `ALTER INDEX name {VISIBLE \| INVISIBLE}`                                                                                                                                                                                                                                                                 |    ❌     |                                                                 |
| `ALTER {CHECK \| CONSTRAINT} name [NOT] ENFORCED`                                                                                                                                                                                                                                                         |    ❌     |                                                                 |
| `CHANGE [COLUMN] old new definition [FIRST \| AFTER col]`                                                                                                                                                                                                                                                 |    ✅     | Memory tables.                                                  |
| `MODIFY [COLUMN] col definition [FIRST \| AFTER col]`                                                                                                                                                                                                                                                     |    ✅     | Memory tables.                                                  |
| `RENAME COLUMN old TO new`                                                                                                                                                                                                                                                                                |    ✅     | Memory tables.                                                  |
| `RENAME {INDEX \| KEY} old TO new`                                                                                                                                                                                                                                                                        |    ✅     | Memory tables.                                                  |
| `RENAME [TO \| AS] new_tbl_name`                                                                                                                                                                                                                                                                          |    ✅     | Memory tables.                                                  |
| `ALGORITHM [=] {DEFAULT \| INSTANT \| INPLACE \| COPY}`                                                                                                                                                                                                                                                   |    ✅     | Memory tables. `DEFAULT` and `COPY`.                            |
| `LOCK [=] {DEFAULT \| NONE \| SHARED \| EXCLUSIVE}`                                                                                                                                                                                                                                                       |    ✅     | Memory tables.                                                  |
| `{WITHOUT \| WITH} VALIDATION`                                                                                                                                                                                                                                                                            |    ✅     | Memory tables.                                                  |
| `[DEFAULT] CHARACTER SET [=] cs [COLLATE [=] co]`                                                                                                                                                                                                                                                         |    ✅     | Memory tables.                                                  |
| `CONVERT TO CHARACTER SET cs [COLLATE co]`                                                                                                                                                                                                                                                                |    ✅     | Memory tables.                                                  |
| `{DISABLE \| ENABLE} KEYS`                                                                                                                                                                                                                                                                                |    ✅     | Memory tables.                                                  |
| `{DISCARD \| IMPORT} TABLESPACE`                                                                                                                                                                                                                                                                          |    ❌     |                                                                 |
| `ORDER BY col [, col] ...`                                                                                                                                                                                                                                                                                |    ❌     |                                                                 |
| `FORCE`                                                                                                                                                                                                                                                                                                   |    ✅     | Memory tables.                                                  |
| Table options `COMMENT`, `AUTO_INCREMENT`                                                                                                                                                                                                                                                                 |    ✅     | Memory tables.                                                  |
| `ENGINE = engine`, `ROW_FORMAT`, `ENCRYPTION`, `TABLESPACE`, `DATA DIRECTORY`, and the other table options listed under CREATE TABLE                                                                                                                                                                      |    ❌     |                                                                 |
| `ALTER TABLE ... PARTITION BY ...` (repartition), `REMOVE PARTITIONING`                                                                                                                                                                                                                                   |    ❌     |                                                                 |
| `ADD PARTITION`, `DROP PARTITION`, `DISCARD PARTITION ... TABLESPACE`, `IMPORT PARTITION ... TABLESPACE`, `TRUNCATE PARTITION`, `COALESCE PARTITION`, `REORGANIZE PARTITION`, `EXCHANGE PARTITION`, `ANALYZE PARTITION`, `CHECK PARTITION`, `OPTIMIZE PARTITION`, `REBUILD PARTITION`, `REPAIR PARTITION` |    ❌     |                                                                 |

### ALTER DATABASE, VIEW, EVENT, PROCEDURE, FUNCTION, INSTANCE, SERVER, USER, TABLESPACE, LOGFILE GROUP, RESOURCE GROUP

| Feature                                                                                                                       | Supported | Notes |
| :---------------------------------------------------------------------------------------------------------------------------- | :-------: | ----- |
| `ALTER {DATABASE \| SCHEMA} db [CHARACTER SET] [COLLATE] [ENCRYPTION] [READ ONLY]`                                            |    ❌     |       |
| `ALTER VIEW v ...` (redefines the view)                                                                                       |    ❌     |       |
| `ALTER EVENT name ...` (schedule, completion, rename, enable/disable, comment, body)                                          |    ❌     |       |
| `ALTER PROCEDURE name characteristics`                                                                                        |    ❌     |       |
| `ALTER FUNCTION name characteristics`                                                                                         |    ❌     |       |
| `ALTER INSTANCE {ENABLE \| DISABLE} INNODB REDO_LOG`                                                                          |    ❌     |       |
| `ALTER INSTANCE ROTATE INNODB MASTER KEY`                                                                                     |    ❌     |       |
| `ALTER INSTANCE ROTATE BINLOG MASTER KEY`                                                                                     |    ❌     |       |
| `ALTER INSTANCE RELOAD TLS [FOR CHANNEL ...] [NO ROLLBACK ON ERROR]`                                                          |    ❌     |       |
| `ALTER INSTANCE RELOAD KEYRING`                                                                                               |    ❌     |       |
| `ALTER SERVER name OPTIONS (...)`                                                                                             |    ❌     |       |
| `ALTER USER [IF EXISTS] user [auth_option] ... [REQUIRE ...] [WITH ...] [password_option \| lock_option] ...`                 |    ❌     |       |
| `ALTER USER [IF EXISTS] USER() ...` (current user)                                                                            |    ❌     |       |
| `ALTER USER ... DEFAULT ROLE {NONE \| ALL \| role [, role] ...}`                                                              |    ❌     |       |
| `ALTER USER ... REPLACE 'current' [RETAIN CURRENT PASSWORD]`                                                                  |    ❌     |       |
| `ALTER USER ... DISCARD OLD PASSWORD`                                                                                         |    ❌     |       |
| `ALTER USER ... {ADD \| MODIFY \| DROP} {2 \| 3} FACTOR ...` and `INITIATE REGISTRATION`, `FINISH REGISTRATION`, `UNREGISTER` |    ❌     |       |
| `ALTER TABLESPACE name ADD DATAFILE / DROP DATAFILE / RENAME TO / SET {ACTIVE \| INACTIVE} / AUTOEXTEND_SIZE / ENCRYPTION`    |    ❌     |       |
| `ALTER LOGFILE GROUP name ADD UNDOFILE 'f' ENGINE = NDB`                                                                      |    ❌     |       |
| `ALTER RESOURCE GROUP name [VCPU = ...] [THREAD_PRIORITY = n] [ENABLE \| DISABLE [FORCE]]`                                    |    ❌     |       |

## RENAME, TRUNCATE, and table maintenance

| Feature                                                                                        | Supported | Notes |
| :--------------------------------------------------------------------------------------------- | :-------: | ----- |
| `RENAME TABLE a TO b [, c TO d] ...`                                                           |    ❌     |       |
| `RENAME USER old TO new [, ...]`                                                               |    ❌     |       |
| `TRUNCATE [TABLE] tbl_name`                                                                    |    ❌     |       |
| `ANALYZE [NO_WRITE_TO_BINLOG \| LOCAL] TABLE t [, t] ...`                                      |    ❌     |       |
| `ANALYZE TABLE t UPDATE HISTOGRAM ON col [, col] ... [WITH n BUCKETS] [AUTO \| MANUAL] UPDATE` |    ❌     |       |
| `ANALYZE TABLE t UPDATE HISTOGRAM ON col USING DATA 'json'`                                    |    ❌     |       |
| `ANALYZE TABLE t DROP HISTOGRAM ON col [, col] ...`                                            |    ❌     |       |
| `OPTIMIZE [NO_WRITE_TO_BINLOG \| LOCAL] TABLE t [, t] ...`                                     |    ✅     |       |
| `CHECK TABLE t [, t] ... [FOR UPGRADE \| QUICK \| FAST \| MEDIUM \| EXTENDED \| CHANGED]`      |    ❌     |       |
| `REPAIR [NO_WRITE_TO_BINLOG \| LOCAL] TABLE t [, t] ... [QUICK] [EXTENDED] [USE_FRM]`          |    ❌     |       |
| `CHECKSUM TABLE t [, t] ... [QUICK \| EXTENDED]`                                               |    ❌     |       |

## SHOW

| Feature                                                                                                                                         | Supported | Notes                                                                                                                   |
| :---------------------------------------------------------------------------------------------------------------------------------------------- | :-------: | ----------------------------------------------------------------------------------------------------------------------- |
| `SHOW TABLES`                                                                                                                                   |    ✅     |                                                                                                                         |
| `SHOW TABLES [FROM db]`                                                                                                                         |    ✅     |                                                                                                                         |
| `SHOW [FULL] TABLES [IN db]`, `SHOW [FULL] TABLES [LIKE 'p' \| WHERE expr]`                                                                     |    ✅     |                                                                                                                         |
| `SHOW {DATABASES \| SCHEMAS} [LIKE 'p' \| WHERE expr]`                                                                                          |    ✅     |                                                                                                                         |
| `SHOW [FULL] {COLUMNS \| FIELDS} FROM tbl [{FROM \| IN} db] [LIKE 'p' \| WHERE expr]`                                                           |    ✅     |                                                                                                                         |
| `SHOW EXTENDED {COLUMNS \| FIELDS}`, `SHOW {COLUMNS \| FIELDS} IN tbl`                                                                          |    ❌     |                                                                                                                         |
| `SHOW CREATE {DATABASE \| SCHEMA} db`                                                                                                           |    ✅     |                                                                                                                         |
| `SHOW CREATE DATABASE IF NOT EXISTS db`                                                                                                         |    ❌     |                                                                                                                         |
| `SHOW CREATE TABLE tbl`                                                                                                                         |    ✅     |                                                                                                                         |
| `SHOW CREATE VIEW v`, `SHOW CREATE EVENT e`, `SHOW CREATE FUNCTION f`, `SHOW CREATE PROCEDURE p`, `SHOW CREATE TRIGGER t`, `SHOW CREATE USER u` |    ❌     |                                                                                                                         |
| `SHOW {INDEX \| INDEXES \| KEYS} FROM tbl [{FROM \| IN} db]`                                                                                    |    ✅     |                                                                                                                         |
| `SHOW EXTENDED {INDEX \| INDEXES \| KEYS}`, `SHOW INDEX IN tbl`, `SHOW INDEX ... WHERE expr`                                                    |    ❌     |                                                                                                                         |
| `SHOW [GLOBAL \| SESSION] STATUS [LIKE \| WHERE]`                                                                                               |    ❌     |                                                                                                                         |
| `SHOW [GLOBAL \| SESSION] VARIABLES [LIKE 'p']`                                                                                                 |    ✅     |                                                                                                                         |
| `SHOW VARIABLES WHERE expr`                                                                                                                     |    ✅     |                                                                                                                         |
| `SHOW ENGINES`, `SHOW [STORAGE] ENGINES`, `SHOW ENGINE name STATUS`, `SHOW ENGINE INNODB MUTEX`, `SHOW ENGINE NDB STATUS`                       |    ❌     |                                                                                                                         |
| `SHOW ERRORS [LIMIT ...]`, `SHOW COUNT(*) ERRORS`                                                                                               |    ❌     |                                                                                                                         |
| `SHOW WARNINGS`                                                                                                                                 |    ✅     |                                                                                                                         |
| `SHOW WARNINGS LIMIT ...`, `SHOW COUNT(*) WARNINGS`                                                                                             |    ❌     |                                                                                                                         |
| `SHOW EVENTS [{FROM \| IN} db] [LIKE \| WHERE]`                                                                                                 |    ❌     |                                                                                                                         |
| `SHOW FUNCTION CODE f`, `SHOW PROCEDURE CODE p`                                                                                                 |    ❌     |                                                                                                                         |
| `SHOW FUNCTION STATUS [LIKE \| WHERE]`, `SHOW PROCEDURE STATUS [LIKE \| WHERE]`                                                                 |    ❌     |                                                                                                                         |
| `SHOW GRANTS [FOR user_or_role [USING role ...]]`                                                                                               |    ✅     | (bare `SHOW GRANTS`, `FOR CURRENT_USER()`, and the connected account; any other account returns `ER_NONEXISTING_GRANT`) |
| `SHOW OPEN TABLES [{FROM \| IN} db] [LIKE \| WHERE]`                                                                                            |    ❌     |                                                                                                                         |
| `SHOW PLUGINS`                                                                                                                                  |    ❌     |                                                                                                                         |
| `SHOW PRIVILEGES`                                                                                                                               |    ❌     |                                                                                                                         |
| `SHOW [FULL] PROCESSLIST`                                                                                                                       |    ❌     | Deprecated.                                                                                                             |
| `SHOW PROFILE [types] [FOR QUERY n] [LIMIT ...]`, `SHOW PROFILES` (deprecated)                                                                  |    ❌     | Deprecated.                                                                                                             |
| `SHOW TABLE STATUS [{FROM \| IN} db] [LIKE \| WHERE]`                                                                                           |    ❌     |                                                                                                                         |
| `SHOW TRIGGERS [{FROM \| IN} db] [LIKE \| WHERE]`                                                                                               |    ❌     |                                                                                                                         |
| `SHOW {CHARACTER SET \| CHARSET} [LIKE 'p' \| WHERE expr]`                                                                                      |    ✅     | Lists the character sets in `information_schema.CHARACTER_SETS`.                                                        |
| `SHOW COLLATION [LIKE \| WHERE]`                                                                                                                |    ✅     | Lists the collations DynamoSQL implements.                                                                              |
| `SHOW BINARY LOG STATUS`                                                                                                                        |    ✅     | (returns ER_NO_BINARY_LOGGING, 1381)                                                                                    |
| `SHOW BINARY LOGS`                                                                                                                              |    ✅     | (returns ER_NO_BINARY_LOGGING, 1381)                                                                                    |
| `SHOW BINLOG EVENTS [IN 'log'] [FROM pos] [LIMIT ...]`                                                                                          |    ❌     |                                                                                                                         |
| `SHOW RELAYLOG EVENTS [IN 'log'] [FROM pos] [LIMIT ...] [FOR CHANNEL c]`                                                                        |    ❌     |                                                                                                                         |
| `SHOW REPLICA STATUS` (no FOR CHANNEL)                                                                                                          |    ✅     | (empty result, 60 columns)                                                                                              |
| `SHOW REPLICAS`                                                                                                                                 |    ❌     |                                                                                                                         |
| `SHOW OPEN TABLES`, `SHOW PRIVILEGES`                                                                                                           |    ❌     |                                                                                                                         |
| `LIKE 'pattern'` and `WHERE expr` clauses on any SHOW                                                                                           |    ❌     |                                                                                                                         |

## DESCRIBE and EXPLAIN

| Feature                                                   | Supported | Notes |
| :-------------------------------------------------------- | :-------: | ----- |
| `DESCRIBE tbl` / `DESC tbl`                               |    ✅     |       |
| `EXPLAIN tbl`                                             |    ❌     |       |
| `DESCRIBE tbl col`                                        |    ✅     |       |
| `DESCRIBE tbl wild`                                       |    ✅     |       |
| `EXPLAIN [FORMAT = {TRADITIONAL \| JSON \| TREE}] stmt`   |    ❌     |       |
| `EXPLAIN FORMAT = JSON INTO @var stmt`                    |    ❌     |       |
| `EXPLAIN [FORMAT = ...] FOR CONNECTION id`                |    ❌     |       |
| `EXPLAIN [FORMAT = ...] FOR {SCHEMA \| DATABASE} db stmt` |    ❌     |       |
| `EXPLAIN ANALYZE [FORMAT = TREE] stmt`                    |    ❌     |       |

## SET

| Feature                                                                              | Supported | Notes                                                              |
| :----------------------------------------------------------------------------------- | :-------: | ------------------------------------------------------------------ |
| `SET @var = expr`                                                                    |    ✅     |                                                                    |
| `SET @var := expr`                                                                   |    ✅     |                                                                    |
| Several assignments in one `SET`                                                     |    ✅     |                                                                    |
| `SET @var = (SELECT ...)`                                                            |    ✅     |                                                                    |
| `SET @@var = expr` (no scope keyword)                                                |    ✅     |                                                                    |
| `SET @@SESSION.var = expr`                                                           |    ✅     |                                                                    |
| `SET time_zone = expr` with no scope keyword                                         |    ✅     |                                                                    |
| `SET SESSION time_zone = expr` and `SET LOCAL time_zone = expr`                      |    ✅     |                                                                    |
| `SET @@LOCAL.var = expr`                                                             |    ❌     |                                                                    |
| `SET GLOBAL var = expr`, `SET @@GLOBAL.var = expr`                                   |    ❌     |                                                                    |
| `SET PERSIST var = expr`, `SET @@PERSIST.var = expr`                                 |    ❌     |                                                                    |
| `SET PERSIST_ONLY var = expr`, `SET @@PERSIST_ONLY.var = expr`                       |    ❌     |                                                                    |
| `SET var = DEFAULT`                                                                  |    ✅     |                                                                    |
| `SET GLOBAL a = x, b = y` (scope applies to later assignments)                       |    ❌     |                                                                    |
| `SET @@time_zone = ...` (session variable forms)                                     |    ✅     |                                                                    |
| `SET collation_connection = expr` with no scope keyword                              |    ✅     |                                                                    |
| `SET lc_messages = expr` with no scope keyword                                       |    ✅     |                                                                    |
| `SET lc_messages = unknown_locale`                                                   |    ❌     |                                                                    |
| `SET param_name = expr` and `SET local_var = expr` in stored programs                |    ❌     |                                                                    |
| `SET autocommit = {0 \| 1}`                                                          |    ✅     | DDL and `START TRANSACTION` implicitly commit an open transaction. |
| `SET sql_log_bin = {OFF \| ON}`                                                      |    ❌     |                                                                    |
| `SET {CHARACTER SET \| CHARSET} {'cs' \| DEFAULT}`                                   |    ❌     |                                                                    |
| `SET NAMES {'cs' [COLLATE 'co'] \| DEFAULT}`                                         |    ❌     |                                                                    |
| `SET [GLOBAL \| SESSION] TRANSACTION ISOLATION LEVEL ...`                            |    ❌     |                                                                    |
| `SET [GLOBAL \| SESSION] TRANSACTION READ {WRITE \| ONLY}`                           |    ❌     |                                                                    |
| `SET [GLOBAL \| SESSION] transaction_isolation = ...`                                |    ✅     | `REPEATABLE-READ`, `READ-COMMITTED`; `test/expression/transaction_isolation.sql` |
| `SET [GLOBAL \| SESSION] transaction_read_only = ...`                                |    ❌     |                                                                    |
| `SET PASSWORD [FOR user] auth_option [REPLACE ...] [RETAIN CURRENT PASSWORD]`        |    ❌     |                                                                    |
| `SET PASSWORD [FOR user] = 'auth_string'`, `SET PASSWORD [FOR user] TO RANDOM`       |    ❌     |                                                                    |
| `SET ROLE DEFAULT / NONE / ALL / ALL EXCEPT role / role [, role]`                    |    ❌     |                                                                    |
| `SET DEFAULT ROLE {NONE \| ALL \| role} TO user [, user]`                            |    ❌     |                                                                    |
| `SET RESOURCE GROUP name [FOR thread_id [, ...]]`                                    |    ❌     |                                                                    |

## Transactions and locking

| Feature                                                                 | Supported | Notes          |
| :---------------------------------------------------------------------- | :-------: | -------------- |
| `BEGIN`                                                                 |    ✅     |                |
| `BEGIN WORK`                                                            |    ✅     |                |
| `START TRANSACTION`                                                     |    ✅     |                |
| `START TRANSACTION READ ONLY`, `READ WRITE`                             |    ✅     |                |
| `START TRANSACTION WITH CONSISTENT SNAPSHOT`                            |    ❌     |                |
| `COMMIT`                                                                |    ✅     |                |
| `COMMIT [WORK] [AND [NO] CHAIN] [[NO] RELEASE]`                         |    ❌     |                |
| `ROLLBACK`                                                              |    ✅     | Memory engine. |
| `ROLLBACK [WORK] [AND [NO] CHAIN] [[NO] RELEASE]`                       |    ❌     |                |
| `SAVEPOINT name`                                                        |    ❌     |                |
| `ROLLBACK [WORK] TO [SAVEPOINT] name`                                   |    ❌     |                |
| `RELEASE SAVEPOINT name`                                                |    ❌     |                |
| `LOCK {TABLE \| TABLES} tbl [AS alias] {READ [LOCAL] \| WRITE} [, ...]` |    ❌     |                |
| `UNLOCK {TABLE \| TABLES}`                                              |    ❌     |                |
| `XA START \| BEGIN xid [JOIN \| RESUME]`                                |    ❌     |                |
| `XA END xid [SUSPEND [FOR MIGRATE]]`                                    |    ❌     |                |
| `XA PREPARE xid`, `XA COMMIT xid [ONE PHASE]`, `XA ROLLBACK xid`        |    ❌     |                |
| `XA RECOVER [CONVERT XID]`                                              |    ❌     |                |

## Prepared statements

| Feature                                                | Supported | Notes |
| :----------------------------------------------------- | :-------: | ----- |
| `PREPARE name FROM 'sql'` and `PREPARE name FROM @var` |    ❌     |       |
| `EXECUTE name`                                         |    ❌     |       |
| `EXECUTE name USING @var [, @var] ...`                 |    ❌     |       |
| `DEALLOCATE PREPARE name`, `DROP PREPARE name`         |    ❌     |       |
| Placeholder `?` in a prepared statement                |    ❌     |       |

## Stored programs, compound statements, and CALL

| Feature                                                                                                                      | Supported | Notes |
| :--------------------------------------------------------------------------------------------------------------------------- | :-------: | ----- |
| `CALL proc_name([args])`, `CALL proc_name` without parentheses                                                               |    ❌     |       |
| `DO expr [, expr] ...`                                                                                                       |    ❌     |       |
| `[label:] BEGIN [statements] END [label]`                                                                                    |    ❌     |       |
| `DECLARE var_name [, ...] type [DEFAULT value]`                                                                              |    ❌     |       |
| `DECLARE name CONDITION FOR mysql_error_code \| SQLSTATE [VALUE] 'state'`                                                    |    ❌     |       |
| `DECLARE {CONTINUE \| EXIT \| UNDO} HANDLER FOR condition [, ...] statement`                                                 |    ❌     |       |
| Handler conditions `SQLWARNING`, `NOT FOUND`, `SQLEXCEPTION`, error code, SQLSTATE, condition name                           |    ❌     |       |
| `DECLARE cursor CURSOR FOR select`                                                                                           |    ❌     |       |
| `OPEN cursor`, `FETCH [[NEXT] FROM] cursor INTO var, ...`, `CLOSE cursor`                                                    |    ❌     |       |
| `IF ... THEN ... [ELSEIF ... THEN ...] [ELSE ...] END IF`                                                                    |    ❌     |       |
| `CASE value WHEN ... THEN ... END CASE` (statement form)                                                                     |    ❌     |       |
| `CASE WHEN condition THEN ... END CASE` (statement form)                                                                     |    ❌     |       |
| `[label:] LOOP ... END LOOP [label]`                                                                                         |    ❌     |       |
| `[label:] WHILE cond DO ... END WHILE [label]`                                                                               |    ❌     |       |
| `[label:] REPEAT ... UNTIL cond END REPEAT [label]`                                                                          |    ❌     |       |
| `LEAVE label`, `ITERATE label`                                                                                               |    ❌     |       |
| `RETURN expr` (stored functions)                                                                                             |    ❌     |       |
| `SIGNAL SQLSTATE [VALUE] 'state' [SET item = value, ...]`, `SIGNAL condition_name [SET ...]`, `SIGNAL mysql_error [SET ...]` |    ❌     |       |
| `RESIGNAL [condition_value] [SET ...]`                                                                                       |    ❌     |       |
| `GET [CURRENT \| STACKED] DIAGNOSTICS target = item, ...`, `GET ... DIAGNOSTICS CONDITION n item`                            |    ❌     |       |

## GRANT and REVOKE

| Feature                                                                                        | Supported | Notes |
| :--------------------------------------------------------------------------------------------- | :-------: | ----- |
| `GRANT priv [(cols)] ON [object_type] level TO user_or_role [WITH GRANT OPTION] [AS user ...]` |    ❌     |       |
| `GRANT PROXY ON user TO user [WITH GRANT OPTION]`                                              |    ❌     |       |
| `GRANT role [, role] ... TO user [WITH ADMIN OPTION]`                                          |    ❌     |       |
| `GRANT` priv level forms `*`, `*.*`, `db.*`, `db.tbl`, `tbl`, `db.routine`                     |    ❌     |       |
| `REVOKE [IF EXISTS] priv [(cols)] ON [object_type] level FROM user [IGNORE UNKNOWN USER]`      |    ❌     |       |
| `REVOKE ALL [PRIVILEGES], GRANT OPTION FROM user`                                              |    ❌     |       |
| `REVOKE PROXY ON user FROM user`                                                               |    ❌     |       |
| `REVOKE [IF EXISTS] role [, role] ... FROM user`                                               |    ❌     |       |

## Replication and binary log

| Feature                                                                                                                                                                                                                                                | Supported | Notes |
| :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :-------: | ----- |
| `CHANGE REPLICATION SOURCE TO option [, option] ... [FOR CHANNEL c]`                                                                                                                                                                                   |    ❌     |       |
| `CHANGE REPLICATION FILTER filter [, filter] ... [FOR CHANNEL c]` (filters `REPLICATE_DO_DB`, `REPLICATE_IGNORE_DB`, `REPLICATE_DO_TABLE`, `REPLICATE_IGNORE_TABLE`, `REPLICATE_WILD_DO_TABLE`, `REPLICATE_WILD_IGNORE_TABLE`, `REPLICATE_REWRITE_DB`) |    ❌     |       |
| `START REPLICA [IO_THREAD \| SQL_THREAD] [UNTIL ...] [connection options] [FOR CHANNEL c]`                                                                                                                                                             |    ❌     |       |
| `STOP REPLICA [IO_THREAD \| SQL_THREAD] [FOR CHANNEL c]`                                                                                                                                                                                               |    ❌     |       |
| `RESET REPLICA [ALL] [FOR CHANNEL c]`                                                                                                                                                                                                                  |    ❌     |       |
| `START GROUP_REPLICATION [USER=...] [PASSWORD=...] [DEFAULT_AUTH=...]`                                                                                                                                                                                 |    ❌     |       |
| `STOP GROUP_REPLICATION`                                                                                                                                                                                                                               |    ❌     |       |
| `PURGE BINARY LOGS TO 'log'`, `PURGE BINARY LOGS BEFORE datetime`                                                                                                                                                                                      |    ❌     |       |
| `RESET BINARY LOGS AND GTIDS [TO n]`                                                                                                                                                                                                                   |    ❌     |       |
| `RESET {BINARY LOGS AND GTIDS \| REPLICA}` (`RESET` option forms)                                                                                                                                                                                      |    ❌     |       |
| `BINLOG 'str'`                                                                                                                                                                                                                                         |    ❌     |       |
| `CACHE INDEX tbl_index_list IN key_cache`                                                                                                                                                                                                              |    ❌     |       |
| `LOAD INDEX INTO CACHE tbl_index_list [IGNORE LEAVES]`                                                                                                                                                                                                 |    ❌     |       |

## Administration, plugins, components, and cloning

| Feature                                                                                                                                                                                                                         | Supported | Notes |
| :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | :-------: | ----- |
| `FLUSH [NO_WRITE_TO_BINLOG \| LOCAL] {option ...}` (`BINARY LOGS`, `ENGINE LOGS`, `ERROR LOGS`, `GENERAL LOGS`, `LOGS`, `OPTIMIZER_COSTS`, `PRIVILEGES`, `RELAY LOGS [FOR CHANNEL c]`, `SLOW LOGS`, `STATUS`, `USER_RESOURCES`) |    ❌     |       |
| `FLUSH {TABLE \| TABLES} [tbl ...] [WITH READ LOCK] [FOR EXPORT]`                                                                                                                                                               |    ❌     |       |
| `KILL [CONNECTION \| QUERY] processlist_id`                                                                                                                                                                                     |    ❌     |       |
| `RESET reset_option [, ...]`                                                                                                                                                                                                    |    ❌     |       |
| `RESET PERSIST [IF EXISTS] [system_var]`                                                                                                                                                                                        |    ❌     |       |
| `HELP 'search_string'`                                                                                                                                                                                                          |    ❌     |       |
| `INSTALL PLUGIN name SONAME 'lib'`, `UNINSTALL PLUGIN name`                                                                                                                                                                     |    ❌     |       |
| `INSTALL COMPONENT 'name' [SET ...]`, `UNINSTALL COMPONENT 'name'`                                                                                                                                                              |    ❌     |       |
| `CLONE LOCAL DATA DIRECTORY [=] 'dir'`                                                                                                                                                                                          |    ❌     |       |
| `CLONE INSTANCE FROM 'user'@'host':port IDENTIFIED BY 'pw' [DATA DIRECTORY ...] [REQUIRE [NO] SSL]`                                                                                                                             |    ❌     |       |
| `RESTART`, `SHUTDOWN`                                                                                                                                                                                                           |    ❌     |       |
| `IMPORT TABLE FROM 'sdi_file' [, ...]`                                                                                                                                                                                          |    ❌     |       |

## Data loading

| Feature                                                                                                                      | Supported | Notes |
| :--------------------------------------------------------------------------------------------------------------------------- | :-------: | ----- |
| `LOAD DATA [LOW_PRIORITY \| CONCURRENT] [LOCAL] INFILE 'f' [REPLACE \| IGNORE] INTO TABLE t ...`                             |    ❌     |       |
| `LOAD DATA ... [PARTITION (...)] [CHARACTER SET cs]`                                                                         |    ❌     |       |
| `LOAD DATA ... FIELDS/COLUMNS TERMINATED BY ... [OPTIONALLY] ENCLOSED BY ... ESCAPED BY ...`                                 |    ❌     |       |
| `LOAD DATA ... LINES STARTING BY ... TERMINATED BY ...`                                                                      |    ❌     |       |
| `LOAD DATA ... IGNORE n {LINES \| ROWS}`                                                                                     |    ❌     |       |
| `LOAD DATA ... (col_or_var, ...) SET col = {expr \| DEFAULT}, ...`                                                           |    ❌     |       |
| `LOAD XML [LOW_PRIORITY \| CONCURRENT] [LOCAL] INFILE 'f' [REPLACE \| IGNORE] INTO TABLE t [ROWS IDENTIFIED BY '<tag>'] ...` |    ❌     |       |

## Lexical syntax

### Literals

| Feature                                                                                                                                 | Supported | Notes                                                   |
| :-------------------------------------------------------------------------------------------------------------------------------------- | :-------: | ------------------------------------------------------- |
| Double-quoted string literal `"text"`                                                                                                   |    ✅     | MySQL treats it as a string unless `ANSI_QUOTES` is on. |
| Single-quoted string literal `'text'`                                                                                                   |    ✅     |                                                         |
| Doubled quote inside a string `'it''s'`, `"say ""hi"""`                                                                                 |    ✅     |                                                         |
| Backslash escapes `\'`, `\"`, `\\`, `\n`, `\t`, `\0`, `\b`, `\r`, `\Z`, `\%`, `\_`                                                      |    ❌     | `\\`                                                    |
| Adjacent string literals concatenate `'a' 'b'`                                                                                          |    ❌     |                                                         |
| Character set introducer `_charset'string'` and `_binary'string'`                                                                       |    ❌     |                                                         |
| National string `N'literal'`                                                                                                            |    ❌     |                                                         |
| Integer literal, signed or unsigned                                                                                                     |    ✅     |                                                         |
| Decimal literal `1.5`, `.5`                                                                                                             |    ✅     | (`SET @myvar = 2.5`)                                    |
| Exponent literal `1e20`, `2.5E-3`                                                                                                       |    ✅     |                                                         |
| Hexadecimal `X'hex'` and `0xhex`                                                                                                        |    ✅     |                                                         |
| Bit value `b'01'` and `0b01`                                                                                                            |    ❌     |                                                         |
| `TRUE` and `FALSE` literals                                                                                                             |    ✅     |                                                         |
| `NULL` literal                                                                                                                          |    ✅     |                                                         |
| Date literal `DATE 'str'`                                                                                                               |    ✅     |                                                         |
| Time literal `TIME 'str'`                                                                                                               |    ✅     |                                                         |
| Timestamp literal `TIMESTAMP 'str'`                                                                                                     |    ✅     |                                                         |
| Date and datetime string forms (`'YYYY-MM-DD'`, `'YYYY-MM-DD hh:mm:ss'`, `'YYYY-MM-DDThh:mm:ss'`, fractional seconds, time zone offset) |    ✅     | (strings used as input).                                |
| Number forms of dates and times (`YYYYMMDD`, `YYMMDDhhmmss`, `hhmmss`)                                                                  |    ❌     |                                                         |
| Time string forms (`'D hh:mm:ss'`, `'hh:mm'`, `'hhmmss'`, fractional)                                                                   |    ❌     |                                                         |
| Interval literal `INTERVAL expr unit` (single unit)                                                                                     |    ✅     | (`DAY` is used).                                        |
| Interval compound units (`'D H:M:S' DAY_SECOND`, `'Y-M' YEAR_MONTH`, and others)                                                        |    ❌     |                                                         |

### Identifiers and qualifiers

| Feature                                                     | Supported | Notes |
| :---------------------------------------------------------- | :-------: | ----- |
| Unquoted identifier                                         |    ✅     |       |
| Backtick-quoted identifier `` `name` ``                     |    ✅     |       |
| Doubled backtick inside an identifier `` `a``b` ``          |    ❌     |       |
| Double-quoted identifier under `ANSI_QUOTES`                |    ❌     |       |
| `db.table` qualifier                                        |    ✅     |       |
| `table.column` qualifier                                    |    ✅     |       |
| `db.table.column` qualifier                                 |    ❌     |       |
| Whitespace around the qualifier dot                         |    ❌     |       |
| Identifier starting with `$`                                |    ❌     |       |
| Alias up to 256 characters, identifiers up to 64 characters |    ❌     |       |

### Variables

| Feature                                                                                                           | Supported | Notes                               |
| :---------------------------------------------------------------------------------------------------------------- | :-------: | ----------------------------------- |
| User variable `@name`                                                                                             |    ✅     |                                     |
| User variable `` @`name` ``, `@'name'`, `@"name"`                                                                 |    ❌     |                                     |
| `@name := expr` assignment inside an expression                                                                   |    ✅     |                                     |
| System variable read `@@name`                                                                                     |    ✅     | (`SELECT @@time_zone`)              |
| Undefined system variable `@@name` raises `ER_UNKNOWN_SYSTEM_VARIABLE` (1193)                                     |    ✅     | (`SELECT @@storage_engine`)         |
| System variable read `@@lower_case_table_names` (returns `0`)                                                     |    ✅     |                                     |
| System variable read `@@default_storage_engine` (returns a non-empty name, `MEMORY` in DynamoSQL)                 |    ✅     |                                     |
| System variable read `@@have_profiling` (returns `YES`)                                                           |    ✅     |                                     |
| `SET` on read-only `@@lower_case_table_names` or `@@have_profiling` raises `ER_INCORRECT_GLOBAL_LOCAL_VAR` (1238) |    ✅     |                                     |
| `SET @@default_storage_engine = ...`                                                                              |    ❌     |                                     |
| `@@version`, `@@version_comment`                                                                                  |    ✅     | Values are fixed DynamoSQL strings. |
| System variable `@@SESSION.name`                                                                                  |    ✅     |                                     |
| System variable `@@GLOBAL.name`, `@@LOCAL.name`                                                                   |    ❌     |                                     |
| System variable `@@PERSIST.name`, `@@PERSIST_ONLY.name`                                                           |    ❌     |                                     |
| Query placeholder `?`                                                                                             |    ❌     |                                     |

### Comments and optimizer hints

| Feature                                                                                                           | Supported | Notes |
| :---------------------------------------------------------------------------------------------------------------- | :-------: | ----- |
| `-- comment` (dash-dash with a space)                                                                             |    ❌     |       |
| `# comment`                                                                                                       |    ❌     |       |
| `/* comment */`                                                                                                   |    ✅     |       |
| Executable comment `/*! code */` and `/*!NNNNN code */` (versioned)                                               |    ❌     |       |
| Optimizer hint `/*+ hint */` after `SELECT`, `INSERT`, `REPLACE`, `UPDATE`, `DELETE`, `EXPLAIN SELECT`            |    ❌     |       |
| Hint `MAX_EXECUTION_TIME(n)`, `SET_VAR(...)`, `RESOURCE_GROUP(...)`, `QB_NAME(...)`                               |    ❌     |       |
| Hint `JOIN_ORDER`, `JOIN_PREFIX`, `JOIN_SUFFIX`, `JOIN_FIXED_ORDER`, `SEMIJOIN`, `NO_SEMIJOIN`, `SUBQUERY`        |    ❌     |       |
| Table and index hints `BKA`, `NO_BKA`, `BNL`, `NO_BNL`, `MERGE`, `NO_MERGE`, `INDEX`, `NO_INDEX`, `MRR`, `NO_ICP` |    ❌     |       |

### Statement separators and execution

| Feature                                           | Supported | Notes |
| :------------------------------------------------ | :-------: | ----- |
| Several statements in one query, separated by `;` |    ✅     |       |
| `DELIMITER` command, `\g`, `\G`, `source`, `\.`   |    ❌     |       |

## Expression syntax

Operator semantics and function behavior are in `FUNCTIONS.md`. The rows below cover the grammar.

### Operators, by family

| Feature                                                 | Supported | Notes                                           |
| :------------------------------------------------------ | :-------: | ----------------------------------------------- |
| Arithmetic `+`, `-`, `*`, `/`                           |    ✅     |                                                 |
| Unary `+expr`, `-expr`                                  |    ✅     |                                                 |
| Integer division `DIV`                                  |    ✅     |                                                 |
| Modulo `MOD` and `%`                                    |    ✅     |
| Bitwise `&`, `\|`, `^`, `~`, `<<`, `>>`                 |    ❌     | See `FUNCTIONS.md`.                             |
| Logical `AND`, `OR`, `XOR`, `NOT`                       |    ✅     |                                                 |
| Symbolic `&&`, `\|\|`, `!`                              |    ❌     | `!` is tested. See `FUNCTIONS.md`.              |
| Comparison `=`, `<>`, `!=`, `<`, `<=`, `>`, `>=`, `<=>` |    ✅     |                                                 |
| Assignment `:=` (outside `SET`)                         |    ✅     |                                                 |
| `                                                       |           | `as string concatenation under`PIPES_AS_CONCAT` | ❌  |     |
| `BINARY expr` prefix (cast to binary string)            |    ❌     | Deprecated.                                     |
| JSON path operators `column -> path`, `column ->> path` |    ✅     |                                                 |

### Predicates and special constructs

| Feature                                                                                                            | Supported | Notes                        |
| :----------------------------------------------------------------------------------------------------------------- | :-------: | ---------------------------- |
| `CASE value WHEN ... THEN ... [ELSE ...] END` (simple)                                                             |    ✅     |                              |
| `CASE WHEN condition THEN ... [ELSE ...] END` (searched)                                                           |    ✅     |                              |
| `CAST(expr AS CHAR)`                                                                                               |    ✅     |                              |
| `CAST(expr AS SIGNED [INTEGER])`                                                                                   |    ✅     |                              |
| `CAST(expr AS UNSIGNED [INTEGER])`                                                                                 |    ✅     |                              |
| `CAST(expr AS DECIMAL[(M[,D])])`                                                                                   |    ✅     |                              |
| `CAST(expr AS DOUBLE)`                                                                                             |    ✅     |                              |
| `CAST(expr AS FLOAT[(p)])`, `CAST(expr AS REAL)`                                                                   |    ✅     |                              |
| `CAST(expr AS DATE)`, `CAST(expr AS DATETIME[(M)])`                                                                |    ✅     |                              |
| `CAST(expr AS TIME[(M)])`                                                                                          |    ✅     |                              |
| `CAST(expr AS YEAR)`                                                                                               |    ❌     |                              |
| `CAST(expr AS BINARY[(N)])`, `CAST(expr AS NCHAR[(N)])`, `CAST(expr AS CHAR[(N)] [CHARACTER SET cs] [COLLATE co])` |    ❌     | `CAST AS CHAR` is tested.    |
| `CAST(expr AS JSON)`                                                                                               |    ✅     |                              |
| `CAST(expr AS type ARRAY)` (multi-valued index)                                                                    |    ❌     |                              |
| `CAST(timestamp AT TIME ZONE tz AS DATETIME[(p)])`                                                                 |    ❌     |                              |
| `CONVERT(expr, type)` and `CONVERT(expr USING charset)`                                                            |    ❌     |                              |
| `COLLATE collation_name` after an expression                                                                       |    ✅     |                              |
| Character set introducer before a string                                                                           |    ❌     |                              |
| `INTERVAL expr unit` (single unit, and `expr unit + date`)                                                         |    ✅     |                              |
| `value MEMBER OF (json_array)`                                                                                     |    ✅     |                              |
| `MATCH (cols) AGAINST (expr [IN NATURAL LANGUAGE MODE \| IN BOOLEAN MODE] [WITH QUERY EXPANSION])`                 |    ❌     |                              |
| Row constructor `(a, b)` and `ROW(a, b)`                                                                           |    ✅     |                              |
| Row comparison `(a, b) op (c, d)`                                                                                  |    ❌     |                              |
| `(expr)` parenthesized expression                                                                                  |    ✅     |                              |
| Escape in `LIKE` with `\`                                                                                          |    ✅     |                              |
| `LIKE ... ESCAPE 'c'`                                                                                              |    ✅     |                              |
| `IS [NOT] UNKNOWN`                                                                                                 |    ❌     |                              |
| `SOUNDS LIKE`, `[NOT] REGEXP`, `[NOT] RLIKE`                                                                       |    ❌     | See `FUNCTIONS.md`.          |
| ODBC escape `{identifier expr}`                                                                                    |    ❌     |                              |
| Placeholders `?` in expressions                                                                                    |    ❌     |                              |
| `EXISTS (subquery)` as an expression                                                                               |    ❌     | See Subqueries under SELECT. |

### JSON path syntax

| Feature                                       | Supported | Notes    |
| :-------------------------------------------- | :-------: | -------- |
| Path scope `$`                                |    ✅     |          |
| Object member `.key`                          |    ✅     |          |
| Quoted object member `."key name"`            |    ✅     |          |
| Array element `[N]`                           |    ✅     |          |
| Last element `[last]`, relative `[last-N]`    |    ❌     | `[last]` |
| Array range `[M to N]`, `[M to last-N]`       |    ❌     |          |
| Array wildcard `[*]`                          |    ✅     |          |
| Object wildcard `.*`                          |    ✅     |          |
| Any depth `**`, `$**.key`, `[prefix]**suffix` |    ❌     |          |

## Other MySQL 8.4 statements

These statements are not implemented. The engine has no handler for them (see the statement switch in `src/query.ts`).

| Feature                                                                | Supported | Notes                       |
| :--------------------------------------------------------------------- | :-------: | --------------------------- |
| `HANDLER tbl OPEN`, `HANDLER tbl READ ...`, `HANDLER tbl CLOSE`        |    ❌     |                             |
| `DO expr`                                                              |    ❌     |                             |
| `LOAD DATA`, `LOAD XML`                                                |    ❌     | See Data loading.           |
| `CALL`, `PREPARE`, `EXECUTE`, `DEALLOCATE PREPARE`                     |    ❌     | See the sections above.     |
| `INSTALL`, `UNINSTALL`, `CLONE`, `RESTART`, `SHUTDOWN`, `IMPORT TABLE` |    ❌     | See Administration.         |
| `CREATE` and `ALTER` for stored programs and objects                   |    ❌     | See CREATE and ALTER above. |

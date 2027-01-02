# Raw engine differences from MySQL 8.4

The raw engine stores data in DynamoDB. This page lists where its behavior differs from MySQL 8.4. Behavior not listed here matches MySQL.

## Primary key required

`CREATE TABLE` in `_dynamodb`, including `CREATE TABLE ... AS SELECT`, fails with `ER_REQUIRES_PRIMARY_KEY` when no primary key is defined. MySQL allows keyless tables. A CTAS does not infer a primary key from the select list.

## REPLACE affectedRows

`REPLACE` counts 1 for each row written. MySQL counts 2 for each row that replaces an existing, different row. The raw engine writes the rows with `TransactWriteItems`, which cannot return the replaced items, so it cannot tell which rows existed.

## UPDATE changedRows

Raw UPDATE `changedRows` does not match MySQL when the update reads rows and writes them back. In that case the raw engine can count rows whose values did not change. MySQL counts only rows whose values changed. An atomic single-row update (see [UPDATE and DELETE atomicity](#update-and-delete-atomicity)) counts only rows whose values changed.

## UPDATE of primary key columns

`UPDATE` cannot change a primary key column. A statement that sets one fails. MySQL changes the row's key.

## UPDATE and DELETE atomicity

A single-table `UPDATE` or `DELETE` is one atomic DynamoDB write when all of these hold:

- The WHERE clause ANDs an equality between each primary key column and a constant of the key's type.
- Every other WHERE condition compares a column with constants using `=`, `<>`, `<`, `<=`, `>`, `>=`, `<=>`, `[NOT] BETWEEN`, `[NOT] IN` (up to 100 values), `IS NULL` or `IS NOT NULL`, combined with `AND` or `OR`.
- For `UPDATE`, each SET value is a constant, or one of these on the same column, with constant arguments:
  - `col = col + n`, `col = n + col`, `col = col - n`
  - `JSON_SET(col, path, value, ...)`
  - `JSON_REMOVE(col, path, ...)`
  - `JSON_ARRAY_APPEND(col, path, value)`, with one path and value

  Paths use only object keys and array indexes, with no `last`, wildcard or range. A call with several paths must not include an array index, and no path may repeat or contain another.

An atomic update applies only when the stored value fits: `col + n` needs a number, `JSON_ARRAY_APPEND` needs an array at the path, and `JSON_SET` and `JSON_REMOVE` need an object or array that holds the path. Otherwise the engine reads the row, computes the new value, and writes it back with no condition check, so a concurrent writer can be overwritten. Any other statement is also handled this way.

Atomic increments use DynamoDB decimal arithmetic, so `0.1 + 0.2` is exactly `0.3`. When the engine reads the row and computes the value, it uses JavaScript doubles.

## INSERT ... ON DUPLICATE KEY UPDATE

### affectedRows

Counts match MySQL when the statement's SET values are plain values (`c = VALUES(c)`, `c = 5`), increments or decrements by the inserted value (`c = c + 1` with an inserted 1), or expressions that cannot be sent to DynamoDB. The exception is a statement whose SET values can all be sent to DynamoDB as a batch update, with no repeated keys. For that statement, the raw engine cannot see whether an existing row changed:

| Row                     | MySQL 8.4 | Raw engine, batch update |
| ----------------------- | --------- | ------------------------ |
| New row                 | 1         | 1                        |
| Existing row, changed   | 2         | 2                        |
| Existing row, unchanged | 1         | 2                        |

### Atomicity

- A multi-row statement is not atomic. Each row is written separately, so an error on a later row leaves earlier rows written.
- Writes apply immediately. `ROLLBACK` does not undo an `INSERT ... ON DUPLICATE KEY UPDATE` statement. In the memory engine, `ROLLBACK` does undo it.
- If the statement repeats a key, or sets a column to an expression that cannot be sent to DynamoDB (for example, a function call), the engine reads the existing rows, computes the new values, and writes them. If another writer changes one of those rows between the read and the write, the computed values overwrite that writer's changes to the columns being set.

### Errors and retries

The raw engine does not retry. A write conflict is returned as an error.

If a row is missing when the update runs, and another writer inserts that row before the statement's insert runs, the statement fails with a `DuplicateItem` error. MySQL would update the row instead.

### Arithmetic on NULL

- `c = c + 1` on a row whose `c` is NULL returns an error. MySQL keeps `c` as NULL.
- `c = c + 1` on a row that has no `c` attribute sets `c` to 1. MySQL would keep `c` as NULL.

## INSERT without a column list

`INSERT INTO t VALUES (...)` without a column list is not supported. The statement fails with `ER_NO: Unsupport sql feature.` before it reaches DynamoDB. Use `INSERT INTO t (cols) VALUES (...)` instead.

## WHERE conditions

### Bare column as a condition

A bare column used as a condition is true when the value is not NULL, not 0, not an empty string, and not false. Numeric and boolean columns match MySQL.

For string columns, MySQL converts the string to a number to decide truth, so `'0'`, `'0.0'`, and `'x'` are false in MySQL. The raw engine treats these values as true.

- `SELECT`: The result matches MySQL. The engine removes the extra rows.
- `UPDATE` and `DELETE`: These statements can change or delete rows that MySQL would not match. For example, `DELETE FROM t WHERE s` deletes rows where `s` is `'x'`.

`NOT col` has the same behavior and the same string difference.

`col IS TRUE` and `col IS FALSE` are not sent to DynamoDB.

### Comparisons do not convert types

The raw engine compares values by their DynamoDB attribute type. It does not convert strings to numbers as MySQL does. For example, if `id` is a string attribute, `WHERE id > 100` matches no rows. MySQL converts `'111'` to 111 and matches `'111'` through `'115'`.

## String collation

String columns on the raw engine behave as `utf8mb4_0900_bin`. Comparisons, sorting, and `DISTINCT` are case-sensitive and accent-sensitive, and trailing spaces are significant. MySQL's default `utf8mb4_0900_ai_ci` ignores case and accents.

The raw engine supports only `utf8mb4_0900_bin` for string columns. PAD collations (`utf8mb4_bin`, `utf8mb4_general_ci`, and others) do not apply trailing-space padding to column comparisons. An explicit `COLLATE utf8mb4_bin` on a column compares the same way as `utf8mb4_0900_bin`. MySQL's result for these queries can depend on the access path, so DynamoSQL does not match MySQL in these cases.

## JOIN USING on sparse tables

Key columns are always present, so the engine knows them. Non-key columns have no schema. For `JOIN ... USING (col)` on a non-key column, the engine decides which table owns `col` from the first row of each table, in FROM order. The first table whose first row has `col` owns it. If no earlier table's first row has `col`, the engine uses the previous table in FROM order.

If the first row of a table lacks a non-key column that later rows have, the join can match on the wrong table.

## Column metadata

DynamoDB declares only the key attributes of a table, so only key columns have a declared type. `SHOW COLUMNS` and `information_schema.COLUMNS` list only the key columns, with these types. GSI key columns use the same mapping, from the index definition.

| DynamoDB type | Partition key   | Sort key        |
| ------------- | --------------- | --------------- |
| N             | DOUBLE          | DOUBLE          |
| S             | VARCHAR(2048)   | VARCHAR(1024)   |
| B             | VARBINARY(2048) | VARBINARY(1024) |

Key rows do not carry MySQL's nullability, default, or comment from the table definition.

A DECIMAL or NUMERIC key column with precision above 15 fails `CREATE TABLE` with `ER_NOT_SUPPORTED_YET`. DynamoDB stores key numbers as N, which the raw engine reads as DOUBLE, so a wider key would lose digits. A wide DECIMAL value written to a non-key column fails with `ER_NOT_SUPPORTED_YET` instead of being stored as a rounded number. Narrow DECIMAL values (precision 15 or less) are stored as numbers.

Non-key columns are not declared or listed anywhere. They do not appear in `SHOW COLUMNS` or `information_schema.COLUMNS`. A non-key type in `CREATE TABLE` is ignored. See [JSON](#json) for how non-key values are stored.

## JSON

Non-key columns hold JSON by convention. The engine reads each non-key attribute as a MySQL JSON value:

| DynamoDB type | JSON value                           |
| ------------- | ------------------------------------ |
| N             | bare number                          |
| S             | bare string                          |
| B             | `{"type":"Buffer","data":[1,2,3,4]}` |
| BOOL          | bare boolean                         |
| NULL          | `null`                               |

Other DynamoDB types (lists and sets) are out of scope and not supported.

- JSON numbers are JavaScript doubles. Integers beyond ±(2^53 − 1) lose precision. See `QUERY_ERATA.md`, JSON integers outside the safe range.
- A JSON object shaped `{"type":"Buffer","data":[...]}` cannot be told apart from a binary value.
- Only SQL `NULL` is stored as a DynamoDB NULL, and only real booleans are stored as BOOL. The strings `'null'`, `'true'` and `'false'` are stored as strings. `INSERT ... VALUES ('a', 'null')` stores the string `null`, so `JSON_TYPE` returns `STRING`. MySQL stores a JSON `null` (or a boolean for `'true'`).
- `JSON_SET`, `JSON_REMOVE` and `JSON_ARRAY_APPEND` updates are atomic in the cases listed under [UPDATE and DELETE atomicity](#update-and-delete-atomicity). Other function-based JSON updates read the row, compute the new document, and write it back with no condition check.

## Indexes

- `UNIQUE` is not supported on DynamoDB tables. `CREATE UNIQUE INDEX`, `UNIQUE` column and table constraints, and `ALTER TABLE ... ADD UNIQUE` fail with `ER_NO`. Memory tables enforce `UNIQUE`.
- `CREATE INDEX` on a DynamoDB table creates a global secondary index. The `USING BTREE` and `USING HASH` clauses are ignored.

## ALTER TABLE

- On DynamoDB tables `ALTER TABLE` supports only `ADD COLUMN`, non-unique `ADD INDEX` / `ADD KEY`, and `DROP INDEX` / `DROP KEY`. Every other clause fails with `ER_NOT_SUPPORTED_YET`. Index names and unsupported clauses are checked before any change is made.
- `ADD COLUMN` changes nothing in DynamoDB. Non-key columns are not declared.
- Index changes in one statement are not atomic. DynamoDB changes one global secondary index at a time, so they run in sequence: index creates first, then drops. If a create fails, the indexes already created by the statement are deleted, but drops that already ran cannot be undone. Dropping and re-adding the same index name in one statement fails with `ER_NOT_SUPPORTED_YET`.
- Creating an index waits until DynamoDB finishes backfilling it, which can take several minutes even on a small table.

## LATERAL

A `LATERAL` derived table runs its inner query once per row of the tables to its left. When the inner query reads a raw table, that is one DynamoDB request per left row.

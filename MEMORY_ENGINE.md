# Memory engine design gaps

DynamoSQL uses the memory engine for every `TEMPORARY` table and every `ENGINE=MEMORY` table. Both kinds of table behave the same way. The memory engine follows MySQL's InnoDB behavior, not the MySQL MEMORY engine. It does not have the MySQL MEMORY engine's limits: TEXT, BLOB, and JSON columns are allowed, and statements are transactional. The sections below list the only places where it differs from InnoDB.

## Column named DB_ROW_ID

A column named `DB_ROW_ID` is a design gap. InnoDB reserves that name for its internal row id, and MySQL rejects it with `ER_WRONG_COLUMN_NAME` in `CREATE TABLE`. The memory engine also rejects it, in both `CREATE TEMPORARY TABLE` and `ENGINE=MEMORY` tables, so the behavior does not depend on the table type.

The memory engine stores a hidden row id under the same name in tables that have no primary key. Allowing a user column with that name would collide with the hidden id.

## Supported column collations

Memory table columns support only these collations:

- `utf8mb4_0900_ai_ci`
- `utf8mb4_0900_as_cs`
- `utf8mb4_0900_bin`
- `utf8mb3_general_ci`
- `binary` (binary strings, such as `VARBINARY` and `BLOB` columns)

Any other column collation fails with `ER_UNKNOWN_COLLATION` and the message `Engine doesn't support collation '<name>'`. This applies to `CREATE TEMPORARY TABLE`, `ENGINE=MEMORY` tables, and `ALTER TABLE ... ADD COLUMN`. MySQL accepts the other collations, so this is a design choice, not a match to MySQL.

## Concurrent transactions

A transaction records the rows it inserts, changes, and deletes. Its reads see the latest committed rows of other sessions plus its own changes. There are no snapshot reads, so a plain `SELECT` inside a transaction sees rows that other sessions commit after the transaction started. InnoDB reads from a snapshot instead.

COMMIT applies those row changes to the table, so transactions that change different rows both keep their changes.

## Row locks

`SELECT ... FOR UPDATE`, `FOR SHARE`, `LOCK IN SHARE MODE`, `OF tbl`, `NOWAIT`, and `SKIP LOCKED` lock rows of `ENGINE=MEMORY` tables. `UPDATE` and `DELETE` take exclusive locks on the rows they change and shared locks on the matching rows of the other tables they join. `INSERT` takes an exclusive lock on the new row, and `REPLACE` and `INSERT ... ON DUPLICATE KEY UPDATE` also lock the conflicting row. A `TEMPORARY` table belongs to one session, so its locks never conflict.

A statement locks exactly the rows that produce its result. A row that fails the `WHERE` or a join condition is never locked and never waited on. Rows dropped by `OFFSET` or `LIMIT` are not locked. With `GROUP BY`, aggregates, `HAVING`, `DISTINCT`, or window functions, every row that feeds the result is locked. Subqueries, derived tables, and CTEs lock nothing unless they carry their own locking clause. Locks are held until the transaction ends. A locking statement under autocommit releases its locks when it finishes.

`FOR UPDATE`, `FOR SHARE`, `UPDATE`, and `DELETE` wait for conflicting locks. Such a statement finds its rows, then locks all of them at once. While it waits it holds none of the new locks. After a wait it runs again from the start against the latest data, so its result reflects the changes the other transaction committed. It sends no rows until it holds every lock. `NOWAIT` fails with `ER_LOCK_NOWAIT` at the first locked row, after any rows already sent. `SKIP LOCKED` leaves out locked rows, and a skipped row does not count toward `OFFSET` or `LIMIT`. Both send rows as they lock them.

A wait longer than `innodb_lock_wait_timeout` seconds, counted across the whole statement, fails with `ER_LOCK_WAIT_TIMEOUT` and keeps the transaction open. A deadlock fails one transaction with `ER_LOCK_DEADLOCK` and rolls it back. A statement that fails for any reason releases the locks it took, and keeps the locks the transaction held before it.

The locks differ from InnoDB in these ways:

- Row locks follow InnoDB's `READ COMMITTED` behavior at every `transaction_isolation` level. Under `REPEATABLE-READ`, InnoDB also keeps locks on every row it scanned.
- A locking `SELECT` or `DELETE` does not wait on a locked row that fails its `WHERE`. InnoDB waits on such a row when it reaches it by a scan.
- `ORDER BY` on a column without an index, with `LIMIT`, keeps only the returned rows locked. InnoDB keeps every row that matches the `WHERE` locked.
- A wait-mode locking read sends no rows until it holds every lock. InnoDB sends rows as it locks them.
- A failed statement releases the locks it took. InnoDB keeps them until the transaction ends.
- A row whose join stops matching during a wait is unlocked. InnoDB keeps it locked.
- Rows read by a subquery in the `WHERE` of an `UPDATE` or `DELETE` are not locked. InnoDB takes shared locks on them.
- There are no gap or next-key locks, and locks are on primary-key records only. A locking read or `UPDATE` with a range does not block another session from inserting a new row into that range.
- Two transactions that insert the same value into a unique secondary index do not wait for each other. The second COMMIT fails with a duplicate-entry error and applies none of its changes. InnoDB makes the second insert wait.
- When a deadlock occurs, the transaction that closed the cycle is rolled back. InnoDB picks the transaction that has changed the fewest rows.
- Lock state is not visible in `information_schema` or `performance_schema`.

DDL on a table waits for every open transaction that has written to it, as InnoDB's metadata lock does. A transaction that has only run plain `SELECT` on a table does not block DDL on it; InnoDB blocks it. Lock state is not visible in `performance_schema.metadata_locks`.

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

COMMIT applies those row changes to the table, so transactions that change different rows both keep their changes. The engine has no row locks yet. When two open transactions change the same row, or insert the same primary key or unique value, the result is not defined: the last COMMIT wins for a changed row, and a COMMIT that would create a duplicate unique value fails with a duplicate-entry error and applies none of its changes. InnoDB makes the second transaction wait instead.

DDL on a table waits for every open transaction that has written to it, as InnoDB's metadata lock does. A transaction that has only run plain `SELECT` on a table does not block DDL on it; InnoDB blocks it. Lock state is not visible in `performance_schema.metadata_locks`.

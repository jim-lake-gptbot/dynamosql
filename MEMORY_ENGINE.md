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

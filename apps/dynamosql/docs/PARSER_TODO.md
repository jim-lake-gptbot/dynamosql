# Parser TODO

Mismatches between node-sql-parser (MySQL grammar) and MySQL 8.4. Each form was checked against MySQL 8.4.11. A wrong AST type in `types/mysql.d.ts` is a parser gap.

- `ALTER TABLE t ADD (a INT, b INT AFTER a)`: a position inside a parenthesized column list is a parse error.
- `ALTER TABLE t ALTER COLUMN a SET VISIBLE` / `SET INVISIBLE`: parse error.
- `ALTER TABLE t RENAME INDEX a TO b` / `RENAME KEY a TO b`: parse error.
- `ALTER TABLE t ADD CONSTRAINT ck CHECK (a > 0) NOT ENFORCED` / `ENFORCED`: parse error (`ALTER CHECK ck ENFORCED` parses).
- `ALTER TABLE t ENCRYPTION = 'Y'`: parse error.
- `ALTER TABLE t ... WITH VALIDATION` / `WITHOUT VALIDATION`: parse error.
- `ALTER TABLE t DISCARD TABLESPACE` / `IMPORT TABLESPACE`: parse error.
- `PARTITION BY ...`, `REMOVE PARTITIONING`, `REORGANIZE PARTITION ... INTO (...)`, `EXCHANGE PARTITION ... WITH TABLE`: parse error. `ADD PARTITION PARTITIONS 3`: parse error.
- `ALTER TABLE db1.t RENAME TO db2.t2`: database-qualified target is not parsed.
- `ALTER TABLE t ADD c INT SRID 4326`: parse error.
- `ALTER TABLE t ADD c INT COLLATE binary`: parse error.
- `ALTER TABLE t ADD CHECK ck2 (a > 0)` (name before CHECK without CONSTRAINT): parse error.
- `ALTER TABLE t ADD CONSTRAINT ck CHECK (a > 0) ENFORCED`: parse error.
- `ALTER TABLE t SET DEFAULT 5`: parse error (only `ALTER COLUMN a SET DEFAULT` parses).

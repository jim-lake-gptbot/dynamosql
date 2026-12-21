# performance_schema

`performance_schema` is a read-only database that shows what DynamoSQL is doing right now and what it has done since startup. It follows MySQL's `performance_schema` where the concept exists (statements, locks, status counters) and adds tables for the DynamoSQL engines (`memory_*`, `mvcc_*`, `dynamodb_*`).

Every table listed below is implemented ✅. Tests are in `apps/dynamosql/test/performance_schema/`.

## Scope and rules

- Every table is read-only. `INSERT`, `UPDATE`, `DELETE`, `TRUNCATE`, `CREATE`, `ALTER`, `DROP` fail with `ER_DBACCESS_DENIED_ERROR`. There is no way to reset counters other than restarting the process.
- Two scopes exist. **Process-local** tables describe the DynamoSQL process you are connected to: sessions, statements, memory tables, locks, DynamoDB call counters, and every table named `mvcc_process_*`. **Global** tables read the MVCC system tables in DynamoDB and show the same rows from any process. Each table below states its scope.
- Sessions are identified by `SESSION_ID`, the same value `CONNECTION_ID()` returns. There is no thread id. Lock tables identify owners by `LOCK_OWNER`.
- Counters start at zero when the process starts. To measure a workload, read a counter before and after and subtract.
- Timer columns are in picoseconds, like MySQL. Divide by `1e12` for seconds, or by `1e9` for milliseconds.
- Only counters, totals and current state are kept. No per-statement data is stored: no statement text, history, or digests. Collection is always on, costs a few integer additions per statement or DynamoDB call, and uses a fixed amount of memory that grows only with the number of tables.
- DynamoSQL does not produce warnings, so there are no warning counters.
- Column types: `BIGINT UNSIGNED` for counts and ids, `VARCHAR` for names, `DATETIME(6)` for timestamps.

## Tables at a glance

| Table | Status | What it shows |
| --- | --- | --- |
| `sessions` | ✅ | One row per open session |
| `global_status` | ✅ | Process-wide counters |
| `session_status` | ✅ | Counters for your session |
| `metadata_locks` | ✅ | DDL locks and `GET_LOCK` locks, held and waiting |
| `memory_tables` | ✅ | Memory and temporary tables: rows, size, auto-increment |
| `memory_indexes` | ✅ | Indexes of memory and temporary tables |
| `mvcc_state` | ✅ | Committed head and cleanup floor of an MVCC domain |
| `mvcc_transactions` | ✅ | Transactions recorded in the MVCC transaction table |
| `mvcc_reader_leases` | ✅ | Active reader leases that hold back vacuum |
| `mvcc_tables` | ✅ | MVCC tables from the catalog with schema version |
| `table_io_waits_summary_by_table` | ✅ | Rows read and written per table |
| `dynamodb_requests_summary_by_operation` | ✅ | DynamoDB calls grouped by operation |
| `dynamodb_requests_summary_by_table` | ✅ | DynamoDB calls grouped by DynamoDB table |
| `mvcc_process_vacuum` | ✅ | Vacuum runs this process made and what they removed |
| `mvcc_process_ddl_commits` | ✅ | DDL commit attempts this process made and their contention |

Not planned: `data_locks` and `data_lock_waits` (the MVCC engine has no row locks yet), per-user and per-host summaries (sessions carry no user identity), `replication_*`, `file_*`.

## Live state tables

### sessions

Process-local. One row per open session. Replaces MySQL's `threads` and `PROCESSLIST`.

| Column | Type | Meaning |
| --- | --- | --- |
| `SESSION_ID` | BIGINT UNSIGNED | Session id. Equals `CONNECTION_ID()` |
| `DB` | VARCHAR | Current database, NULL if none |
| `COMMAND` | VARCHAR | `Query` while a statement runs, `Sleep` otherwise |
| `TIME` | BIGINT UNSIGNED | Seconds in the current command state |
| `START_TIME` | DATETIME(6) | When the session was created |
| `IN_TRANSACTION` | VARCHAR | `YES` or `NO` |
| `LOCK_OWNER` | VARCHAR | Owner string used for `GET_LOCK` leases and lock tables |
| `TEMP_TABLES` | BIGINT UNSIGNED | Number of temporary tables the session owns |

Sessions have no user or host, so those columns do not exist.

### global_status and session_status

Process-local. Name/value pairs, like MySQL. `session_status` shows your session only.

| Column | Type | Meaning |
| --- | --- | --- |
| `VARIABLE_NAME` | VARCHAR | Counter name |
| `VARIABLE_VALUE` | VARCHAR | Counter value |

Counters:

| Name | Meaning |
| --- | --- |
| `Sessions_connected` | Open sessions (`global_status` only) |
| `Uptime` | Seconds since process start (`global_status` only) |
| `Open_temporary_tables` | Temporary tables currently open |
| `Memory_tables` | Memory engine tables currently defined (`global_status` only) |
| `Questions` | Statements executed |
| `Com_select`, `Com_insert`, `Com_update`, `Com_delete`, `Com_replace`, `Com_create_table`, `Com_alter_table`, `Com_drop_table` | Statements by type |
| `Dynamodb_requests` | DynamoDB calls made |
| `Dynamodb_errors` | DynamoDB calls that failed |
| `Dynamodb_throttles` | Calls retried after a throttling error |
| `Dynamodb_consumed_read_units`, `Dynamodb_consumed_write_units` | Capacity units reported by DynamoDB |

### metadata_locks

Locks that exist today: memory-engine DDL locks (shared for readers, exclusive for a writer) and named locks from `GET_LOCK`. Held and pending rows both appear, like MySQL's `metadata_locks`.

| Column | Type | Meaning |
| --- | --- | --- |
| `OBJECT_TYPE` | VARCHAR | `TABLE` or `USER LEVEL LOCK` |
| `OBJECT_SCHEMA` | VARCHAR | Database, NULL for user-level locks |
| `OBJECT_NAME` | VARCHAR | Table name or lock name |
| `LOCK_TYPE` | VARCHAR | `SHARED` or `EXCLUSIVE` |
| `LOCK_STATUS` | VARCHAR | `GRANTED` or `PENDING` |
| `LOCK_OWNER` | VARCHAR | Owner string of the session that holds or requests the lock |
| `WAIT_START` | DATETIME(6) | When a `PENDING` request started waiting, NULL if granted |

Find who blocks whom:

```sql
SELECT w.OBJECT_SCHEMA, w.OBJECT_NAME, w.LOCK_OWNER AS waiting, h.LOCK_OWNER AS holder
FROM performance_schema.metadata_locks w
JOIN performance_schema.metadata_locks h
  ON h.OBJECT_SCHEMA = w.OBJECT_SCHEMA AND h.OBJECT_NAME = w.OBJECT_NAME AND h.LOCK_STATUS = 'GRANTED'
WHERE w.LOCK_STATUS = 'PENDING';
```

### memory_tables

One row per memory-engine table (`ENGINE=MEMORY` and `TEMPORARY`). Temporary tables appear with their owning session.

| Column | Type | Meaning |
| --- | --- | --- |
| `TABLE_SCHEMA` | VARCHAR | Database |
| `TABLE_NAME` | VARCHAR | Table |
| `IS_TEMPORARY` | VARCHAR | `YES` or `NO` |
| `OWNER_SESSION_ID` | BIGINT UNSIGNED | Owning session for temporary tables, NULL otherwise |
| `TABLE_ROWS` | BIGINT UNSIGNED | Rows visible to the committed state |
| `PENDING_ROWS_DELTA` | BIGINT | Net rows added by open, uncommitted transactions |
| `OPEN_TRANSACTIONS` | BIGINT UNSIGNED | Sessions with uncommitted changes to the table |
| `DATA_BYTES_ESTIMATE` | BIGINT UNSIGNED | Estimated size of stored cell values. An estimate, not an exact byte count |
| `INDEX_COUNT` | BIGINT UNSIGNED | Number of indexes |
| `AUTO_INCREMENT` | BIGINT UNSIGNED | Next auto-increment value, NULL if none |

### memory_indexes

| Column | Type | Meaning |
| --- | --- | --- |
| `TABLE_SCHEMA`, `TABLE_NAME` | VARCHAR | Table |
| `INDEX_NAME` | VARCHAR | Index name, `PRIMARY` for the primary key |
| `IS_UNIQUE` | VARCHAR | `YES` or `NO` |
| `INDEX_TYPE` | VARCHAR | `BTREE` or `HASH` |
| `COLUMN_NAMES` | VARCHAR | Comma-separated columns in index order |
| `ENTRY_COUNT` | BIGINT UNSIGNED | Entries in the index |

### mvcc_state

Global. One row per MVCC domain, read from the durable state table.

| Column | Type | Meaning |
| --- | --- | --- |
| `TX_DOMAIN` | VARCHAR | MVCC domain name |
| `HEAD_TX_ID` | BIGINT UNSIGNED | Newest committed transaction at the head of the chain |
| `HIGHEST_COMMITTED_TX_ID` | BIGINT UNSIGNED | Highest committed transaction id |
| `COMPACTED_BELOW_TX_ID` | BIGINT UNSIGNED | Compaction floor: every record below this is committed, unique per identity, and never a tombstone |
| `SCHEMA_ID` | BIGINT UNSIGNED | Current schema version |

### mvcc_transactions

Global. Rows from the durable transaction table. Use it to find old open transactions that stop vacuum from advancing the floor.

| Column | Type | Meaning |
| --- | --- | --- |
| `TX_DOMAIN` | VARCHAR | Domain |
| `TX_ID` | BIGINT UNSIGNED | Transaction id |
| `PARENT_TX_ID` | BIGINT UNSIGNED | Parent in the commit chain, NULL if none |
| `SCHEMA_ID` | BIGINT UNSIGNED | Schema version the transaction ran under |
| `LAST_ALIVE` | DATETIME(6) | Last heartbeat from the owning session |
| `INVALIDATED` | VARCHAR | `YES` if vacuum or another writer invalidated it |
| `STATE` | VARCHAR | `OPEN`, `COMMITTED`, or `INVALIDATED`, derived from the state table |
| `AGE_SECONDS` | BIGINT UNSIGNED | Seconds since `LAST_ALIVE` |

### mvcc_reader_leases

Global.

| Column | Type | Meaning |
| --- | --- | --- |
| `TX_DOMAIN` | VARCHAR | Domain |
| `LEASE_KEY` | VARCHAR | Lease identifier |
| `HEAD_TX_ID` | BIGINT UNSIGNED | Snapshot head the reader needs kept |
| `EXPIRES_AT` | DATETIME(6) | Lease expiry |

### mvcc_tables

Global.

| Column | Type | Meaning |
| --- | --- | --- |
| `TX_DOMAIN` | VARCHAR | Domain |
| `TABLE_SCHEMA`, `TABLE_NAME` | VARCHAR | Table |
| `SCHEMA_ID` | BIGINT UNSIGNED | Schema version that last changed the table |
| `INDEX_COUNT` | BIGINT UNSIGNED | Indexes in the catalog |
| `AUTO_INCREMENT` | BIGINT UNSIGNED | Durable auto-increment counter, NULL if none |

## Counter tables

### table_io_waits_summary_by_table

Process-local. Rows touched per table, split by operation. Covers raw, memory, and mvcc tables. Raw-table inserts are not counted, so `COUNT_INSERT` is 0 for raw tables.

| Column | Type | Meaning |
| --- | --- | --- |
| `OBJECT_TYPE` | VARCHAR | `TABLE` |
| `OBJECT_SCHEMA`, `OBJECT_NAME` | VARCHAR | Table |
| `ENGINE` | VARCHAR | `RAW`, `MEMORY`, or `MVCC` |
| `COUNT_READ`, `COUNT_INSERT`, `COUNT_UPDATE`, `COUNT_DELETE` | BIGINT UNSIGNED | Rows read, inserted, updated, deleted |
| `COUNT_STAR` | BIGINT UNSIGNED | Sum of the four |

### dynamodb_requests_summary_by_operation

Process-local. Raw engine reads that go through PartiQL appear as `ExecuteStatement`; MVCC engine reads appear as `Query` and `Scan`, and MVCC writes as `TransactWriteItems` and `UpdateItem`.

| Column | Type | Meaning |
| --- | --- | --- |
| `OPERATION` | VARCHAR | `GetItem`, `PutItem`, `UpdateItem`, `DeleteItem`, `Query`, `Scan`, `BatchWriteItem`, `BatchGetItem`, `TransactWriteItems`, `DescribeTable`, `CreateTable`, `DeleteTable`, and so on |
| `COUNT_STAR` | BIGINT UNSIGNED | Calls |
| `COUNT_ERRORS` | BIGINT UNSIGNED | Failed calls |
| `COUNT_THROTTLED` | BIGINT UNSIGNED | Calls retried after a throttling error (only retries DynamoSQL itself performs; AWS SDK internal retries are not visible) |
| `SUM_TIMER_WAIT` | BIGINT UNSIGNED | Total call latency in picoseconds. Divide by `COUNT_STAR` for the average |
| `SUM_CONSUMED_UNITS` | DOUBLE | Capacity units reported by DynamoDB |
| `SUM_ITEMS` | BIGINT UNSIGNED | Items returned or written |

### dynamodb_requests_summary_by_table

Same columns as the operation table, grouped by `(TABLE_NAME, OPERATION)`, where `TABLE_NAME` is the DynamoDB table name. Use it to see which table is expensive.

### mvcc_process_vacuum

Process-local. One row per MVCC domain this process has vacuumed. The `RUNNING` and run statistics describe vacuum runs made by this process only.

| Column | Type | Meaning |
| --- | --- | --- |
| `TX_DOMAIN` | VARCHAR | Domain |
| `RUNNING` | VARCHAR | `YES` while a vacuum run is in flight in this process |
| `RUN_COUNT` | BIGINT UNSIGNED | Runs since start |
| `LAST_START`, `LAST_END` | DATETIME(6) | Last run |
| `LAST_DURATION` | BIGINT UNSIGNED | Picoseconds |
| `LAST_VERSIONS_REMOVED` | BIGINT UNSIGNED | Dead row versions deleted by the last run |
| `TOTAL_VERSIONS_REMOVED` | BIGINT UNSIGNED | Total since start |
| `LAST_TX_INVALIDATED` | BIGINT UNSIGNED | Abandoned transactions invalidated by the last run |
| `LAST_FLOOR` | BIGINT UNSIGNED | Cleanup floor after the last run |

### mvcc_process_ddl_commits

Process-local. Counts DDL commits made by this process.

| Column | Type | Meaning |
| --- | --- | --- |
| `TX_DOMAIN` | VARCHAR | Domain |
| `COUNT_COMMITS` | BIGINT UNSIGNED | DDL commits completed |
| `COUNT_RETRIES` | BIGINT UNSIGNED | Retries caused by concurrent state changes |
| `COUNT_FAILED` | BIGINT UNSIGNED | Commits that gave up |
| `MAX_RETRIES_ONE_COMMIT` | BIGINT UNSIGNED | Most retries a single commit needed |

## Operating the database with it

Which sessions are running a statement:

```sql
SELECT SESSION_ID, DB, TIME, IN_TRANSACTION
FROM performance_schema.sessions WHERE COMMAND = 'Query';
```

Which DynamoDB tables are busy or throttled:

```sql
SELECT TABLE_NAME, OPERATION, COUNT_STAR, COUNT_THROTTLED, SUM_CONSUMED_UNITS, SUM_TIMER_WAIT / COUNT_STAR / 1e9 AS avg_ms
FROM performance_schema.dynamodb_requests_summary_by_table
ORDER BY SUM_CONSUMED_UNITS DESC;
```

Why is vacuum not reclaiming space: look for old open transactions and long reader leases.

```sql
SELECT TX_ID, STATE, AGE_SECONDS FROM performance_schema.mvcc_transactions
WHERE STATE = 'OPEN' ORDER BY AGE_SECONDS DESC LIMIT 10;
SELECT * FROM performance_schema.mvcc_reader_leases ORDER BY HEAD_TX_ID;
SELECT * FROM performance_schema.mvcc_process_vacuum;
```

Measure one workload: read the counters, run it, read them again, and subtract.

```sql
SELECT VARIABLE_NAME, VARIABLE_VALUE FROM performance_schema.session_status WHERE VARIABLE_NAME LIKE 'Dynamodb%';
-- run the workload
SELECT VARIABLE_NAME, VARIABLE_VALUE FROM performance_schema.session_status WHERE VARIABLE_NAME LIKE 'Dynamodb%';
```

Memory use of in-memory tables:

```sql
SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_ROWS, DATA_BYTES_ESTIMATE
FROM performance_schema.memory_tables ORDER BY DATA_BYTES_ESTIMATE DESC;
```

## Differences from MySQL

- Only the tables listed here exist. `SHOW TABLES` lists them.
- `sessions` replaces `threads` and the processlist. It has no thread id, user or host.
- No `setup_*` tables exist, so collection cannot be configured at run time.
- Timers exist only on DynamoDB request tables and measure wall-clock time per call.
- `DATA_BYTES_ESTIMATE` and DynamoDB capacity units are approximations.

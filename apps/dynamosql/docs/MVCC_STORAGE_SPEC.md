# MVCC storage specification

`P` is the client's DynamoDB namespace. Every physical table name in this spec is `P`, then `_`, then the rest of the name: `P__mvcc_state` is `${namespace}__mvcc_state`, and `P_${dynamodb_table}` is `${namespace}_${dynamodb_table}`.

## Transactions

1. Acquire snapshot S and create the transaction record with a fresh `tx_uuid`, a newly allocated `tx_id=T`, and `parent_tx_id=S`.
2. Write its spill payloads and all row/index records in as many batches as needed. Confirm every write and the resulting schema before publishing the head.
3. Read current state H, M, F, and schema together. Apply the commit checks below, then atomically finalize the transaction's `parent_tx_id=H` and update state `head_tx_id=T`, `parent_tx_id=H`, `highest_committed_tx_id=MAX(M, T)`, and the resulting `schema_id`.

Commit checks:

- T already in H's committed chain means success; do not publish it again.
- The current schema must equal S's schema. DML preserves that schema; DDL publishes its prepared replacement.
- No commit after S on H's chain may have written a row or index identity that T writes.
- Reads used to prepare T must return the same base rows and values at H as at S, including missing-key lookups and predicate/range reads. Apply T's own statements in the same order when checking their read dependencies.
- T must exceed the committed TX_ID of every row or index identity it replaces, including tombstones. Validate SQL constraints against H plus T's writes.
- Publication atomically requires the observed state head and floor to be unchanged, `T>=F`, an unfenced transaction, and an unexpired reader lease if and only if a reader lease was created.

Transactions that pass these checks may commit out of TX_ID order. A failed publication condition requires reading state again and repeating the checks. A data or schema conflict requires a new snapshot and transaction identity; explicit transactions return a conflict without replaying client-visible statements.

`tx_uuid` remains unchanged across retries. After an allocation timeout, read the attempted `tx_id`: matching UUID confirms allocation; another UUID requires a new ID. After a commit timeout, check the state's committed chain. Absence from the chain leaves the outcome unresolved while the transaction remains eligible to commit; a changed head alone does not prove failure.

Row and spill writes are immutable and retry with identical contents. Each staging request atomically conditions its writes on the validated head. Staging and commit require `tx_id>=F`. Cleanup must not race writes or publication that can still succeed. Committed parent links are immutable.

## `P__mvcc_state`

| Column                    | Type | Purpose                                                                                                                                         |
| ------------------------- | ---- | ----------------------------------------------------------------------------------------------------------------------------------------------- |
| `tx_domain`               | S    | Partition key                                                                                                                                   |
| `head_tx_id`              | N    | Latest committed transaction H; not necessarily the greatest TX_ID                                                                              |
| `highest_committed_tx_id` | N    | Greatest TX_ID in the committed chain M                                                                                                         |
| `parent_tx_id`            | N    | Previous committed head                                                                                                                         |
| `schema_id`               | N    | Committed schema                                                                                                                                |
| `compacted_below_tx_id`   | N    | Compaction floor F; every record strictly below F is committed, each identity has at most one such record, and that record is never a tombstone |
| `dirty_tx_ids`            | M    | Map from a data table generation name (`dynamodb_table`) to N, the highest TX_ID of a commit with an update or delete for that table            |

Genesis values are zero; schema 0 is an empty catalog. M and F are monotonic, with `F<=M`; H may decrease. Commit changes head/parent/maximum/schema and sets `dirty_tx_ids` entries; vacuum advances F and removes `dirty_tx_ids` entries. Update only affected fields.

A commit containing an update or delete plan entry for a data table sets `dirty_tx_ids[dynamodb_table]` to the greater of its current value and T in its state update, where T is the commit's TX_ID. Inserts never set an entry. Vacuum removes every entry below the new F in the same update that sets F, conditioned on each removed entry's observed value, so a concurrent commit that dirties the table fails that update and F is not advanced. A table generation is clean for a snapshot when its entry is absent or below the snapshot's F and the reading transaction has no staged write for it. On a clean table, every visible record for an identity is the only record at or below the snapshot, so readers may evaluate filters and projections server side.

## `P__mvcc_transaction`

| Column         | Type | Purpose                                                                                                                                                         |
| -------------- | ---- | --------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tx_domain`    | S    | Partition key                                                                                                                                                   |
| `tx_id`        | N    | Sort key                                                                                                                                                        |
| `tx_uuid`      | S    | Stable UUID for allocation retries                                                                                                                              |
| `last_alive`   | N    | Last writer heartbeat in Unix epoch seconds, for vacuum only                                                                                                    |
| `invalidated`  | BOOL | Permanently fences an uncommitted transaction. Vacuum sets it on stale transactions; a writer sets it on its own transaction if it gives up trying to commit it |
| `parent_tx_id` | N    | Validated head; finalized as the committed predecessor at publication                                                                                           |
| `schema_id`    | N    | Resulting schema                                                                                                                                                |
| `payload_zstd` | B    | Compressed JSON changes                                                                                                                                         |

Create the record before writing table data. DML carries forward the parent's schema; DDL names its new schema. Commitment is determined exclusively by the state head and ancestor chain. Retain transaction records for ancestry and retry resolution.

Transaction and spill records let concurrent writers stage non-conflicting changes in parallel and let readers resolve in-flight work without blocking. The committed state head and ancestor chain determine which writes are visible. A read-only transaction never creates a transaction record; it takes a reader lease only if it chooses to protect a snapshot, reader leases are NOT required unless the reader requires them for correctness; a large number of writes do NOT require a consistent read so will NOT take a reader lease. Before returning results, an unleased reader may read the commit log from its starting head through the head observed after its fetches and retry, when the observed state shows that vacuum could have made the result inconsistent.

Writers initialize `last_alive=NOW()` and refresh it every minute. Only vacuum inspects the timestamp. Readers must never read it or use it to infer transaction status. Once a transaction is on the committed head's chain, its heartbeat is irrelevant. Heartbeats, staging, and publication atomically require `invalidated` to be absent.

Allocate `tx_id` by querying the domain's highest sort key descending with `Limit=1`, then conditionally inserting highest+1. Start at 1 when empty. On collision, refresh and retry; on timeout, resolve using `tx_uuid`. Allocation never advances the committed head. Retain records so IDs cannot be reused.

Each change records the written `pk` and `kind` (`insert`, `update`, or `delete`). `values` contains complete non-key attributes for the new row, using storage names; updates are full row images, not patches. TX_ID comes from the enclosing transaction. Deletes write the key and `DELETED=true`; index deletes also retain their identity attributes.

`previous_row_tx_id` is optional when the writer already knows the prior row's TX_ID, such as read-modify-write. It is not expected for unconditional updates or INSERTs over tombstones. Never read a prior row just to populate it; its absence changes neither visibility nor commit validation.

JSON represents native N as exact numbers, S as strings, BOOL as booleans, and NULL as null. Every B value uses `{"base64":"..."}` with padded base64, including binary keys, BLOBs, binary DOUBLEs, compressed SQL JSON, INDEX_TX_ID, and B-typed INDEX_KEY. Decode the wrapper to bytes before writing. Empty B uses `{"base64":""}`; it differs from null.

`payload_zstd`, decoded (insert, read-modify-write update, delete, unconditional update):

```json
{
  "overflow": true,
  "changes": [
    {
      "kind": "insert",
      "table_uuid": "00000000-0000-4000-8000-000000000003",
      "dynamodb_table": "orders_00000000-0000-4000-8000-000000000002",
      "pk": { "id": 1 },
      "values": { "name": "new order", "receipt": { "base64": "AP8=" } }
    },
    {
      "kind": "update",
      "table_uuid": "00000000-0000-4000-8000-000000000003",
      "dynamodb_table": "orders_00000000-0000-4000-8000-000000000002",
      "pk": { "id": 2 },
      "values": { "name": "updated order", "receipt": null },
      "previous_row_tx_id": 40
    },
    {
      "kind": "delete",
      "table_uuid": "00000000-0000-4000-8000-000000000003",
      "dynamodb_table": "orders_00000000-0000-4000-8000-000000000002",
      "pk": { "id": 3 },
      "previous_row_tx_id": 39
    },
    {
      "kind": "update",
      "table_uuid": "00000000-0000-4000-8000-000000000003",
      "dynamodb_table": "orders_00000000-0000-4000-8000-000000000002",
      "pk": { "id": 4 },
      "values": { "name": "unconditional replacement", "receipt": null }
    }
  ]
}
```

`pk` records the target partition-key attribute and value. For HASH writes this is the indexed column's storage attribute or `INDEX_KEY`, as selected by the definition. For BTREE and nonunique HASH writes, also record the complete physical `INDEX_TX_ID`, including the assigned change ordinal. Staging retries reuse these keys. An empty payload is `{"overflow":false,"changes":[]}`. Read-only transactions need no record.

For a rebuild, the DDL resource intents record the same logical `table_uuid` and the physical `dynamodb_table` to create or retire.

```json
{
  "overflow": false,
  "changes": [
    {
      "kind": "create_table",
      "table_uuid": "00000000-0000-4000-8000-000000000003",
      "dynamodb_table": "orders_00000000-0000-4000-8000-000000000007"
    },
    {
      "kind": "retire_table",
      "table_uuid": "00000000-0000-4000-8000-000000000003",
      "dynamodb_table": "orders_00000000-0000-4000-8000-000000000002"
    }
  ]
}
```

## `P__mvcc_tx_transaction_spill_D`

| Column         | Type | Purpose                                       |
| -------------- | ---- | --------------------------------------------- |
| `tx_id`        | N    | Partition key                                 |
| `spill_id`     | N    | Sort key; stable identity for each spill item |
| `payload_zstd` | B    | Compressed JSON changes                       |

When the transaction payload has `overflow=true`, Query every spill item for its `tx_id`. No pointers or counts. Persist each spill's intent before its referenced writes; confirm all spill writes before commit. Retry the same spill key with identical contents.

Spill payloads use the same change entries:

```json
{
  "changes": [
    {
      "kind": "insert",
      "table_uuid": "00000000-0000-4000-8000-000000000003",
      "dynamodb_table": "orders_00000000-0000-4000-8000-000000000002",
      "pk": { "id": 5 },
      "values": { "name": "another order", "receipt": { "base64": "" } }
    }
  ]
}
```

## `P__mvcc_auto_increment_D`

| Column       | Type | Purpose                                     |
| ------------ | ---- | ------------------------------------------- |
| `table_uuid` | S    | Partition key identifying the logical table |
| `next_id`    | N    | First unreserved ID                         |

- Each logical table has one counter, initially 1 or the declared starting value. Hidden DB_ROW_ID and declared AUTO_INCREMENT share it.
- Reserve a positive number of IDs with one atomic `UpdateItem` using `SET #next_id = if_not_exists(#next_id, :start) + :increment` and `ReturnValues=ALL_NEW`. Bind `:start` to the table's starting value (default 1) and `:increment` to the number of IDs requested. The returned `next_id` gives the inclusive range `[next_id - increment, next_id - 1]`.
- Counter updates are independent of SQL transactions and survive rollback. Consume each confirmed range once. Abandon ambiguous reservations and never return unused IDs after rollback or restart.
- Each process keeps its reserved ranges by domain and logical `table_uuid`. Hidden IDs remain stable through row updates.
- Apply MySQL generated-value and LAST_INSERT_ID rules only to declared AUTO_INCREMENT columns. Hidden IDs are positive signed BIGINTs. Declared IDs obey their column range. Step is 1.
- For an explicitly supplied AUTO_INCREMENT ID, bind `:new_next_id` to the supplied ID plus one. Issue an `UpdateItem` with `SET #next_id = :new_next_id` and condition `#next_id < :new_next_id`. If `:new_next_id` exceeds the table's starting value, also allow `attribute_not_exists(#next_id)` in the condition. If the condition fails, proceed with the explicit insert and its usual uniqueness checks.
- An explicit insert can occupy an ID in another inserter's reserved range. If a generated ID collides with an explicit ID, the inserter may skip the consumed ID and retry with the next generated ID, or return the duplicate-key error to the client.
- A preserving rebuild uses the existing counter and advances it if necessary to cover the largest copied generated value plus one. TRUNCATE publishes an empty physical generation under the same `table_uuid` and keeps the counter and outstanding reservations. ALTER starting values must exceed retained keys.

## `P__mvcc_schema`

| Column         | Type | Purpose                          |
| -------------- | ---- | -------------------------------- |
| `tx_domain`    | S    | Partition key                    |
| `schema_id`    | N    | Sort key                         |
| `payload_zstd` | B    | Complete compressed JSON catalog |

Schemas are immutable and retained. Query the domain's highest `schema_id` descending with `Limit=1`; conditionally insert highest+1. Schema 0 is genesis. A DDL schema-ID collision requires a new attempt with a new schema ID. One catalog per item; no schema spill.

- Resolve databases by name within the snapshot catalog. Assign a fresh `table_uuid` on CREATE TABLE and preserve it across renames and preserving rebuilds. Store each physical generation’s name in `dynamodb_table`. A UUID suffix is conventional. Never republish a retired generation.
- Columns have `column_name` and stable lowercase `dynamodb_name`; no numeric column IDs. New columns use a unique storage name, adding `_2`, `_3`, etc. as needed; do not reuse names within a physical generation. Rename changes `column_name` and index references, not stored attribute names. Column order defines SELECT */implicit INSERT order.
- Use normalized MySQL types, defaults, precision, charset, and collation. Irrelevant parameters are null. Fold ASCII A–Z for identifier lookup; preserve display names. Exclude temporary tables and built-in databases.
- Every key is in `indexes`: `index_name`, `unique`, and `columns` (SQL column names). PRIMARY is unique; its `dynamodb_name` selects the data partition-key attribute. With no declared PK, PRIMARY has `columns=["DB_ROW_ID"]`. Secondary indexes have `index_uuid`, `dynamodb_table`, and `index_type`, which is `BTREE` for an ordered index or `HASH` for a hash index. [MVCC_HASH_INDEX.md](MVCC_HASH_INDEX.md) controls the PRIMARY partition-key encoding and HASH index encodings. [MVCC_ORDERED_INDEX.md](MVCC_ORDERED_INDEX.md) controls BTREE index encodings.
- Indexes use full columns and ASC order. PK columns are non-nullable. Physical key changes create new generations. Renames preserve physical names.
- `default` is `{"kind":"none"}`, `{"kind":"literal","value":...}`, `{"kind":"now"}`, or `{"kind":"expression","sql":"<text>"}`.
  - `now` is DEFAULT CURRENT_TIMESTAMP, or one of its aliases NOW, LOCALTIME, or LOCALTIMESTAMP. Its precision is the column's `fsp`. Valid only on DATETIME and TIMESTAMP.
  - `expression` is a parenthesized default. `sql` holds the canonical SQL text without the outer parentheses, and the engine re-parses it. Valid on any column type, including BLOB, TEXT, and JSON.
- A `literal` default is evaluated once at CREATE or ALTER and must be valid for the column type. BLOB, TEXT, JSON, and geometry columns take no literal default except NULL.
- `now` and `expression` defaults are never stored in the catalog as values. The engine evaluates them at statement time for each inserted row that omits the column and for each explicit `DEFAULT` in INSERT or UPDATE SET. `now` uses the statement timestamp, so every row of one statement receives the same value. An expression sees the row's other column values, per MySQL rules.
- `on_update` is absent or `null`, or `{"kind":"now"}` for ON UPDATE CURRENT_TIMESTAMP with precision equal to the column's `fsp`. Valid only on DATETIME and TIMESTAMP.
- The writer applies `on_update` when an UPDATE, or the update branch of INSERT ... ON DUPLICATE KEY UPDATE, changes at least one column value of the row and the statement does not assign the `on_update` column itself. The value is the statement timestamp at the column's `fsp`, written as part of the row's full new image like any other column. A statement that leaves every value unchanged writes nothing and does not apply `on_update`.
- A column may have both `default` and `on_update`.
- Rename preserves `default` and `on_update`. An expression default that references a renamed column is rewritten with the new SQL name in `sql`.

`payload_zstd`, decoded:

```json
{
  "tx_domain": "shop",
  "databases": [
    {
      "name": "shop",
      "charset": "utf8mb4",
      "collation": "utf8mb4_bin",
      "tables": [
        {
          "table_uuid": "00000000-0000-4000-8000-000000000003",
          "name": "orders",
          "dynamodb_table": "orders_00000000-0000-4000-8000-000000000002",
          "charset": "utf8mb4",
          "collation": "utf8mb4_bin",
          "columns": [
            {
              "column_name": "id",
              "dynamodb_name": "id",
              "mysql_type": "BIGINT",
              "nullable": false,
              "unsigned": true,
              "auto_increment": true,
              "length": null,
              "precision": 20,
              "scale": 0,
              "fsp": null,
              "charset": null,
              "collation": null,
              "default": { "kind": "none" },
              "on_update": null,
              "comment": ""
            },
            {
              "column_name": "name",
              "dynamodb_name": "name",
              "mysql_type": "VARCHAR",
              "nullable": false,
              "unsigned": false,
              "auto_increment": false,
              "length": 100,
              "precision": null,
              "scale": null,
              "fsp": null,
              "charset": "utf8mb4",
              "collation": "utf8mb4_bin",
              "default": { "kind": "none" },
              "on_update": null,
              "comment": ""
            },
            {
              "column_name": "receipt",
              "dynamodb_name": "receipt",
              "mysql_type": "VARBINARY",
              "nullable": true,
              "unsigned": false,
              "auto_increment": false,
              "length": 32,
              "precision": null,
              "scale": null,
              "fsp": null,
              "charset": null,
              "collation": null,
              "default": { "kind": "literal", "value": null },
              "on_update": null,
              "comment": ""
            },
            {
              "column_name": "updated_at",
              "dynamodb_name": "updated_at",
              "mysql_type": "TIMESTAMP",
              "nullable": false,
              "unsigned": false,
              "auto_increment": false,
              "length": null,
              "precision": null,
              "scale": null,
              "fsp": 6,
              "charset": null,
              "collation": null,
              "default": { "kind": "now" },
              "on_update": { "kind": "now" },
              "comment": ""
            }
          ],
          "indexes": [
            {
              "index_name": "PRIMARY",
              "unique": true,
              "columns": ["id"],
              "dynamodb_name": "id"
            },
            {
              "index_name": "name_unique",
              "index_uuid": "00000000-0000-4000-8000-000000000009",
              "index_type": "BTREE",
              "unique": true,
              "columns": ["name"],
              "dynamodb_table": "orders_name_unique_00000000-0000-4000-8000-000000000009"
            }
          ]
        }
      ]
    }
  ],
  "schema_id": 7
}
```

## `P_${dynamodb_table}`

Use the table’s `dynamodb_table` value from the snapshot schema verbatim after the `P_` prefix.

| Column                  | Type       | Purpose                                 |
| ----------------------- | ---------- | --------------------------------------- |
| PRIMARY `dynamodb_name` | N/S/B      | Partition key                           |
| `TX_ID`                 | N          | Sort key; creating transaction          |
| `DELETED`               | BOOL       | True for a tombstone; absent means live |
| Column `dynamodb_name`  | N/S/B/NULL | User value; lowercase attribute name    |

User attributes are lowercase; system attributes are uppercase. `column_name` is the SQL name; `dynamodb_name` is the stored name. A direct PK attribute also holds its user value.

DynamoDB rejects an empty S or B partition key. A primary key whose partition-key value would be empty is illegal: reject the write. This applies to a direct string or binary PK holding `''` and to a `DB_ROW_KEY` that would be empty.

The partition key uses the hash key encoding from [MVCC_HASH_INDEX.md](MVCC_HASH_INDEX.md#primary-partition-key). PRIMARY uses its single column's storage name when its definition selects a direct key. All other declared primary keys use `DB_ROW_KEY`, which holds the hash key, and the column attributes hold the original SQL values. Without a declared PK, `DB_ROW_ID` (native N) is generated and excluded from user columns. The two never coexist in one table.

Live rows contain every user column. Tombstones contain only key attributes and DELETED. PK updates tombstone the old key and write the new row. Coalesce repeated writes; failed statements never enter the transaction overlay.

Point reads Query the partition key with `TX_ID<=M`, descending, until the first visible record. Scans resolve each PK at one snapshot across pages. Apply predicates/LIMIT after visibility.

## `P_${index.dynamodb_table}`

Use the secondary index's `dynamodb_table` value from the snapshot schema verbatim after the `P_` prefix. Each secondary index has its own table. Its `index_type` and `unique` flag select the key layout. Every index table has these attributes:

| Column                       | Type       | Purpose                                                 |
| ---------------------------- | ---------- | ------------------------------------------------------- |
| `TX_ID`                      | N          | Creating transaction                                    |
| `DELETED`                    | BOOL       | True for a tombstone; absent means live                 |
| Index column `dynamodb_name` | N/S/B/NULL | Indexed user value                                      |
| PK column `dynamodb_name`    | N/S/B      | Target primary-key value                                |
| `DB_ROW_ID`                  | N          | Target generated partition key, for a hidden PK         |
| `DB_ROW_KEY`                 | S/B        | Target partition key when the declared PK is not direct |

Store overlapping index/PK attributes once. Preserve identity values on index tombstones. Column renames retain these storage names. The target PK is an item attribute and never part of the key, except where a hash key appends it for a NULL component. Index changes commit with row changes. Validate live target rows at the same snapshot.

The logical index identity determines which writes coalesce, which writes conflict, and which versions reads and vacuum retain. For a unique non-NULL tuple, the identity is the indexed tuple. For nonunique and NULL-containing entries, the identity is the pair (indexed tuple, target PK). Read the target PK from the item's PK attributes. Reassigning a unique non-NULL tuple within one transaction produces one final mapping.

### Ordered indexes (`BTREE`)

| Key               | Type | Value                                                   |
| ----------------- | ---- | ------------------------------------------------------- |
| `INDEX_PARTITION` | S    | Partition key; always `ALL`                             |
| `INDEX_TX_ID`     | B    | Sort key; framed index values, TX_ID and change ordinal |

[MVCC_ORDERED_INDEX.md](MVCC_ORDERED_INDEX.md) defines `INDEX_TX_ID`. Its sort keys use `weightString`, and every collation is NO PAD. Trailing spaces are significant in keys, including under `ascii_bin` and `ascii_general_ci`, which MySQL treats as PAD SPACE. See [character weights](MVCC_ORDERED_INDEX.md#character-weights).

Every ordered sort key ends with the eight-byte TX_ID and a four-byte ordinal unique within that transaction and index. The declared index columns have a combined 1012-byte budget. [Secondary sort key](MVCC_ORDERED_INDEX.md#secondary-sort-key).

### Hash indexes (`HASH`)

| Key                | Type  | Value                                                                             |
| ------------------ | ----- | --------------------------------------------------------------------------------- |
| HASH partition key | N/S/B | Indexed column’s own attribute for a direct key, or `INDEX_KEY` for a derived key |
| `TX_ID`            | N     | Unique HASH sort key, the creating transaction                                    |
| `INDEX_TX_ID`      | B     | Nonunique HASH sort key, eight-byte TX_ID followed by four-byte change ordinal    |

[MVCC_HASH_INDEX.md](MVCC_HASH_INDEX.md) defines the key. A direct key uses the indexed column's `dynamodb_name` as the partition key and stores the value once. Character values use `canonicalString`, and every collation is NO PAD. A hash index supports only equality lookups. A row whose hash index key would be an empty S or B is not saved in that index. Lookups, unique checks and other uses of the index may not work correctly for such rows.

## Column values

| SQL type  | Stored value                                                               |
| --------- | -------------------------------------------------------------------------- |
| Integer   | Exact N                                                                    |
| BIT       | Exact N                                                                    |
| DECIMAL   | SQL value in N for precision 1–15, scaled integer in B for precision 16–65 |
| FLOAT     | N preserving binary32 value                                                |
| DOUBLE    | N in range; otherwise ordered binary64 in B                                |
| Character | Raw S                                                                      |
| TEXT      | Raw S                                                                      |
| Binary    | Raw B                                                                      |
| BLOB      | Raw B                                                                      |
| JSON      | Zstd-compressed UTF-8 JSON in B                                            |
| DATE      | N signed days since 1970-01-01                                             |
| DATETIME  | N signed UTC calendar epoch microseconds                                   |
| TIMESTAMP | N signed Unix epoch microseconds                                           |
| TIME      | N signed duration microseconds                                             |
| YEAR      | N calendar year, 1901 through 2155                                         |
| SQL NULL  | Native NULL                                                                |

For integer columns the row stores the exact SQL integer in N. BOOL and BOOLEAN are aliases for TINYINT(1), including values such as −1 and 2. At the encoder boundary BIGINT and SERIAL use `bigint`; the smaller integer types use integral `number`. BIT(M) uses `number` through 53 bits and `bigint` above 53 bits. Marshal bigint directly as decimal digits for DynamoDB N and preserve those digits in transaction payloads and retries.

For DECIMAL(p,s), apply SQL coercion to the declared precision and scale before creating the encoder input or lookup value.

- **Precision 1–15.** Supply the SQL value as a finite JS `number` and store that value as DynamoDB N. For SQL 1.50 the input and direct key are `1.5`. The schema supplies the scale of two when reading the value back. Normalize either zero to positive zero. At these precisions every distinct value on the declared decimal grid rounds to a distinct binary64 value, including fractions such as 0.10. Serialize the N value with a decimal spelling that round-trips at the column scale. Binary index components use eight bytes.
- **Precision 16–65.** Supply the signed `bigint` coefficient `n = x * 10^s`, formed from the exact decimal input. SQL 1.50 supplies `150n` at scale two. Require `abs(n) <= 10^p - 1` and store B containing `n` in signed little-endian two's complement. Use the smallest whole byte count `w` with `10^p - 1 < 2^(8*w - 1)` for every value of that definition. Decode with the schema scale. Binary equality uses these canonical bytes. Evaluate range predicates on decoded coefficients or use the ordered index.

Store character and TEXT values as their SQL column values without adding collation padding. Preserve user-visible trailing spaces in row and index payload attributes. Key derivation never trims or pads.

Every non-NULL column value must be valid for its declared type after SQL coercion, defaults and precision have been applied. This holds in every SQL mode. Reject invalid values before writing a row, index entry, transaction payload or spill. MySQL error values and placeholders have no storage encoding. On read, an encoding outside the column’s storage domain is a storage error and the read must fail.

Store temporal counts as exact integer N attributes. The index encoder takes the same integer values for DATE, DATETIME, TIMESTAMP, TIME and YEAR. The binary widths below apply to index components. DynamoDB stores the row values as N.

Validate DATE and DATETIME calendar fields before converting them to epoch counts. Require an actual Gregorian date from `1000-01-01` through `9999-12-31`, and for DATETIME require a valid time of day at the declared precision. Reject zero dates, zero month or day, and impossible dates such as `2023-02-29`. A zero TIMESTAMP is also invalid for storage. A standalone YEAR must resolve to an integer from 1901 through 2155 inclusive. Reject `YEAR 0000`.

| Type      | Encoder input                      | Unit and domain                                                                                                                          |
| --------- | ---------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| DATE      | integral `number`, signed 32-bit   | Proleptic Gregorian calendar days from 1970-01-01 (day 0). The preceding date is day −1.                                                 |
| DATETIME  | signed 64-bit `bigint`             | Whole microseconds from 1970-01-01 00:00:00, interpreting calendar fields in UTC independently of the session time zone.                 |
| TIMESTAMP | signed 64-bit `bigint`             | Whole Unix epoch microseconds. Apply session timezone conversion at SQL input and output.                                                |
| TIME      | integral `number`, signed duration | Whole microseconds in the inclusive range ±3,020,399,000,000. Every value is exact in a JS number. The index component uses eight bytes. |
| YEAR      | integral `number`, signed 32-bit   | The resolved calendar year, 1901 through 2155 inclusive. Store and index the year itself.                                                |

For DATETIME, TIMESTAMP and TIME, the SQL precision step is `10^(6-fsp)` microseconds. Enforce the MySQL range of the declared type. Marshal and unmarshal 64-bit counts and transaction payloads with exact integer arithmetic. Converting epoch microseconds through a JS number can merge adjacent values.

DOUBLE uses B if and only if its finite binary64 value is outside the [native N range](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/HowItWorks.NamingRulesDataTypes.html). This includes nonzero underflow and overflow magnitudes; zero uses N. In-range values must use N with a decimal representation preserving binary64. NaN and infinities are invalid.

The B value is exactly the eight order-preserving IEEE binary64 bytes from [index value encoding](MVCC_ORDERED_INDEX.md#value-bytes), without a tuple marker or terminator. Writers select N/B for each value; readers inspect the returned DynamoDB attribute type for every value, never infer it for the whole column. To decode B: if its high bit is 0, complement all bits; otherwise flip the high bit. Interpret the restored bits as IEEE binary64.

Key-condition and filter expressions must cover both native types: use numeric bounds for N and encoded binary bounds for B. Handle out-of-N-range bounds without constructing invalid N expression values. Binary bounds are passed as B expression values; mixed N/B values must not be compared as one native numeric type. Resolve MVCC visibility before mutable-value filtering, except on a clean table (see the state table), where a server-side filter on a user column cannot drop a newer version.

SQL JSON column, decoded:

```json
{ "active": true, "tags": ["new", "paid"], "quantity": 2, "note": null }
```

JSON null is compressed JSON, distinct from native SQL NULL:

```json
null
```

## Time

`NOW()` is NTP-synchronized local time in Unix epoch seconds; DynamoDB provides no server-side `NOW()` for conditions. Clients are encouraged to compare local time with HTTP response `Date` headers when creating leases or transactions. If the measured difference exceeds five seconds, abort the operation with a clock-skew error to the user.

Correctness must not depend on clock agreement. Vacuum must conditionally fence transactions and remove expired reader leases before reclaiming their records; all dependent operations check those fences. Arbitrary clock skew may cause another process to reclaim a live client's transaction or lease, preventing reads or commits from completing, but must not permit an invalid commit or result.

## `P__mvcc_reader_lease`

| Column       | Type | Purpose                       |
| ------------ | ---- | ----------------------------- |
| `tx_domain`  | S    | Partition key                 |
| `lease_key`  | S    | Sort key; unique reader lease |
| `head_tx_id` | N    | Protected snapshot head       |
| `expires_at` | N    | Expiry/TTL seconds            |

- Read H, M, F, and schema from one state snapshot. Create the lease for H atomically conditioned on H still being the current head. Retry if the head changed. Confirm acquisition before reads. Lease keys never repeat; renewal preserves the snapshot.
- Hold through transaction/iterator completion. Lease duration is 10 seconds; renew every second, conditioned on the lease existing and unexpired. Release deletes it. Never recreate a lost lease.
- Stop after the last confirmed deadline. Strongly read and validate the lease after dependent reads and before output/completion; snapshot-dependent commits check it atomically. A lost lease aborts the operation, even if the local clock considers it unexpired.
- Before excluding an expired lease from retention, vacuum conditionally deletes it using its observed `expires_at`. If renewal wins the race, reread the lease before proceeding. TTL deletion alone is not a cleanup barrier.
- Vacuum must preserve every unexpired lease's snapshot and all later snapshots in commit-chain order, including their required older row records.

## Visibility and cleanup

For snapshot head H, highest committed TX_ID M, and cleanup floor F:

`visible(tx_id) = tx_id<=M AND (tx_id<F OR tx_id=M OR tx_id is on H's parent chain)`.

Every record strictly below the snapshot's F is committed, each identity has at most one such record, and that record is never a tombstone. A reader may therefore treat any record with `TX_ID<F` as live, never as a tombstone, and never as superseded by another record below F. Records at or above F still require version resolution. A reader keeps the F it observed with H even if vacuum later advances the domain's floor.

Select the greatest visible transaction per PK; a tombstone means absent. Overlay own successful statements. Authoritative reads are strongly consistent. Use H, M, and F from the same snapshot.

F guarantees committed records strictly below F; M identifies a committed transaction at M. When F=M, these guarantees cover every remaining record with `TX_ID<=M`: a descending point Query with `Limit=1` needs no ancestry check. Otherwise, check ancestry for candidates with `F<=TX_ID<M`.

1. In order: read current state H, M, F; read every page of the domain's reader leases; then read every transaction with `F<=tx_id<=M`. Use strongly consistent reads and H's committed chain. New readers can acquire H or a later head in commit-chain order, never an earlier head.
2. Before inspecting a heartbeat, verify that the transaction is absent from the current head's chain. If `last_alive<NOW()-600`, atomically set `invalidated=true` conditioned on the observed heartbeat and head being unchanged. Retry if either changed. Choose C no greater than M or any unfenced transaction ID outside H's chain in the scanned range. Delete fenced transactions' row/index records strictly below C.
3. Delete every superseded record strictly below C, then every tombstone strictly below C, so a crash never leaves an older live version without its tombstone. Use the leased heads to preserve the row and index versions visible to each protected snapshot. Each identity keeps at most one record below C, and that record is not a tombstone. Records at/above C are untouched.
4. After exhaustive cleanup has finished, conditionally set `compacted_below_tx_id=C` only if `compacted_below_tx_id<C`. Partial scans are not completion proof. Overlapping workers must preserve each other's protected records.

Retain transaction manifests/spills for recovery. Never reclaim an unresolved transaction still eligible to commit. Cleanup above the floor does not advance F. Committed staging retries may confirm existing contents but never recreate reclaimed records.

DDL persists data/index-table resource intents before provisioning. Copy at a protected snapshot using the DDL transaction ID and resulting schema. Complete provisioning and constraint checks before commit. Recovery cleans losing DDL; no separate job/takeover protocol.

Delete a retired data/index generation only after its retirement commits and no protected snapshot in commit-chain order still needs it. Target only recorded physical identities; never reuse names. Reconcile delayed resource operations from durable intents. Retain the counter while its logical `table_uuid` is in use by the current catalog or any retained operation.

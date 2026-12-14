# MVCC hash index encoding

This document controls HASH indexes (`index_type` `HASH`) and the data-table partition key: keys used only for equality lookup, with no range scans and no ordering. [MVCC_ORDERED_INDEX.md](MVCC_ORDERED_INDEX.md) controls ORDERED (`BTREE`) indexes.

Character values are normalized with `canonicalString` from `@dynamosql/mvcc-index-encode`. [Equality key](../../../packages/mvcc-index-encode/STRING_ENCODING.md#equality-key) defines its output.

## Identity

- Resolve index `columns` through schema `column_name` to stable `dynamodb_name`. Apply SQL column coercion and precision rules before encoding.
- Two keys are equal exactly when SQL equality holds for every component under the column types and collations.
- Persist original column values separately. A hash key cannot recover the original value.
- Hash keys have no order. Range predicates and ORDER BY on a hash index require an ordered index or SQL evaluation.
- Re-encode lookup values using the index column's own type, scale and collation.

## Normalized component bytes

Each component has one byte form that depends only on its value and its column definition. `LE_w(x)` is little-endian in exactly w bytes, two's complement for signed values.

| Type                                      | Normalized bytes                                                           | Width    |
| ----------------------------------------- | -------------------------------------------------------------------------- | -------- |
| TINYINT, SMALLINT, MEDIUMINT, INT, BIGINT | `LE_w(x)` with w of 1, 2, 3, 4 or 8 by declared type, signed or unsigned   | Fixed    |
| BIT(M)                                    | `LE_w(x)` unsigned, `w = ceil(M/8)`                                        | Fixed    |
| FLOAT                                     | IEEE binary32, little-endian                                               | Fixed    |
| DOUBLE                                    | IEEE binary64, little-endian                                               | Fixed    |
| DECIMAL(p,s)                              | Binary64 LE or signed LE coefficient by precision, see [DECIMAL](#decimal) | Fixed    |
| DATE                                      | Signed epoch-day count, LE_4                                               | Fixed    |
| DATETIME, TIMESTAMP                       | Signed epoch microsecond count, LE_8                                       | Fixed    |
| TIME                                      | Signed duration in whole microseconds, LE_8                                | Fixed    |
| YEAR                                      | Signed 32-bit calendar year, `LE_4(year)`, 1901 through 2155 inclusive     | Fixed    |
| Character, TEXT                           | UTF-8 bytes of `canonicalString(value, collation)`                         | Variable |
| Binary, BLOB                              | Stored bytes                                                               | Variable |

- Integer width never depends on the value.
- For FLOAT and DOUBLE, apply SQL precision and normalize either zero to positive zero. NaN and infinities are invalid. A DOUBLE has the same bytes whether its column value is stored as N or B.
- Encode only exact integer counts within the temporal type's storage domain. [Column values](MVCC_STORAGE_SPEC.md#column-values)
- Every collation is NO PAD, so trailing spaces are part of the value. Reject unsupported collations.
- JSON, spatial, ENUM and SET columns cannot appear in a hash index. Reject such definitions.

### DECIMAL

At precision 1–15, the direct key is the unscaled SQL number. For a digest, feed that same value as eight IEEE binary64 bytes, little-endian, with zero normalized to positive zero. At precision 16–65, feed the scaled bigint coefficient as `LE_w(n)` at the width specified for the row. A direct wide DECIMAL key is an owned Buffer of those same bytes. Both digest paths use fixed-width frames. [DECIMAL inputs and storage](MVCC_STORAGE_SPEC.md#column-values)

## Key representation

Choose the representation once from the declared index columns. Writes and lookups use it for every row in the same physical generation. `getMaxIndexBytes(spec)` reports the maximum HASH output size in the last column.

| Index definition                                                                                  | Encoder result and partition-key type                                                                                                                                           | Maximum bytes                          |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------- |
| Composite, or any column permits NULL                                                             | SHA-256 Buffer (B)                                                                                                                                                              | 32                                     |
| One NOT NULL integer, BIT, FLOAT or DOUBLE                                                        | Exact integer or precision-adjusted float as N. BIGINT, SERIAL and BIT(54–64) return `bigint`. Smaller integers (including BOOL/BOOLEAN), BIT(1–53) and floats return `number`. | Effective numeric width below          |
| One NOT NULL DECIMAL(p,s), p ≤ 15                                                                 | SQL value as a `number` (N)                                                                                                                                                     | 8                                      |
| One NOT NULL DECIMAL(p,s), p ≥ 16                                                                 | Fixed-width coefficient as a Buffer (B)                                                                                                                                         | Declared coefficient width `w`         |
| One NOT NULL character or TEXT column with maximum canonical UTF-8 length strictly below 32 bytes | `canonicalString(value, collation)` (S)                                                                                                                                         | `getCanonicalBytes(collation, length)` |
| One NOT NULL binary or BLOB column with declared maximum at most 2048 bytes                       | Stored bytes (B)                                                                                                                                                                | Declared byte length                   |
| Every other supported definition, including temporal columns                                      | SHA-256 Buffer (B)                                                                                                                                                              | 32                                     |

For direct numeric keys, count the SQL width in bytes. TINYINT and BOOL/BOOLEAN use 1, SMALLINT uses 2, MEDIUMINT uses 3, INT and FLOAT use 4, and BIGINT and DOUBLE use 8. BIT(M) uses `ceil(M/8)`. Aliases use their resolved SQL type. Return the integer in its declared JS representation even when its current value is small. Marshal a bigint N key exactly across writes, lookups and retries. Persisting an N key also requires that its value fits the native N range. The DOUBLE row-value fallback to B only applies where the key definition permits that stored value. [Column values](MVCC_STORAGE_SPEC.md#column-values)

For every supported character collation, the declared bound is one byte per ASCII character or four per utf8mb4 character. A bound of exactly 32 selects SHA-256 even for an empty input. Byte limits apply to the declared binary width in the same way, with 2048 inclusive for raw binary.

Use the column's own `dynamodb_name` for a direct key when the stored column value is the key throughout the definition's accepted range. This includes direct numeric keys, wide DECIMAL coefficients, raw binary keys and short strings with binary collations. A short string under a folding collation uses a separate S attribute so the row keeps its original spelling. An empty S or B partition key is illegal for PRIMARY and the row is omitted from a secondary HASH index. [Hash index storage](MVCC_STORAGE_SPEC.md#hash-indexes-hash)

## Primary partition key

The PRIMARY definition is encoded as a hash key. PK columns forbid NULL, so the NULL rules never apply. The data-table sort key is numeric `TX_ID`.

| Primary definition | Attribute                | Value                                      |
| ------------------ | ------------------------ | ------------------------------------------ |
| One direct column  | Column's `dynamodb_name` | Its stored N, S or B value                 |
| Other declared PK  | `DB_ROW_KEY`             | The S or B key from the table above        |
| No declared PK     | `DB_ROW_ID`              | Generated positive signed BIGINT, native N |

- `DB_ROW_KEY` holds the derived key, and the column attributes keep the original SQL values.
- `DB_ROW_KEY` for a declared PK is its encoding, not an allocated surrogate. Each physical generation uses the representation selected by its PRIMARY definition for every row.

## Hashed keys

The hashed key is `SHA-256` of the concatenated component frames in index order, applied once, 32 bytes.

| Component                                     | Frame                                                |
| --------------------------------------------- | ---------------------------------------------------- |
| Fixed-width value                             | Its normalized bytes                                 |
| Variable-width value                          | `LE_4(byte length)` followed by its normalized bytes |
| NULL, in a column that permits NULL           | `00`                                                 |
| Non-NULL value, in a column that permits NULL | `01` followed by its frame as above                  |

- The schema fixes each component's type and nullability, and every variable-width value carries its length, so distinct component lists never produce the same input bytes.

### Encoded primary-key suffix

A HASH encoder with any nullable column takes `(values, encodedPrimaryKey)` on every call. A nonnullable HASH encoder takes only `(values)`. When at least one index component is NULL, append the already-encoded data-table partition key once after the last index frame and before finalizing SHA-256. For an all-non-NULL tuple the digest covers only the index frames.

| Encoded primary key                  | Final bytes fed to SHA-256                                                                                                               |
| ------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------- |
| Buffer                               | Its bytes verbatim, including any zero bytes                                                                                             |
| String                               | Its UTF-8 bytes verbatim                                                                                                                 |
| Bigint, including a generated row ID | Eight little-endian bytes of the integer modulo 2^64. The PK definition fixes signedness and permits the full signed or unsigned domain. |
| Number                               | Eight-byte IEEE binary64, little-endian, with either zero encoded as positive zero                                                       |

The framed index columns determine the start of the suffix. Its end is the end of the hash input, and the PRIMARY definition fixes its representation for the generation. This gives the suffix an unambiguous boundary without a length or type tag. Keep the lengths on variable-width **index components**. For example, the lengths distinguish `('ab', 'c')` from `('a', 'bc')`, whose unframed byte sequences are identical.

## Index table

The partition key is the indexed column's own attribute for a direct key, and `INDEX_KEY` otherwise. A unique HASH index uses numeric `TX_ID` as its sort key. A nonunique HASH index uses binary `INDEX_TX_ID = U64_BE(TX_ID) || U32_BE(change_ordinal)`. Both fields are fixed-width unsigned big-endian integers. Every item, including a tombstone, stores numeric `TX_ID`, the indexed values and the target PK attributes.

For a nonunique HASH index, coalesce writes to one final mapping or tombstone per (indexed tuple, target PK) per transaction. A change of identity tombstones the old mapping and writes the new one. After coalescing, assign consecutive ordinals starting at zero across all entries written to that index by the transaction, including tombstones. Reject a transaction that needs more than 2^32 entries in one index. Persist the partition key and assigned sort key in the transaction payload or spill before staging, and reuse them on retry.

For example, transaction 42 indexes the same non-NULL value for rows 7 and 9. Both items have the same partition key. Their sort keys in hex are `000000000000002a00000000` and `000000000000002a00000001`, respectively.

For a nonunique equality lookup, query the encoded partition in descending sort-key order with `INDEX_TX_ID <= U64_BE(M) || U32_BE(0xffffffff)`, where M is the snapshot's highest committed TX_ID. Apply snapshot visibility to each item's TX_ID. The first visible item for each target PK resolves that mapping, including when it is a tombstone. Carry resolved PKs across pages and resume with the full physical key. Overlay the transaction's own writes and validate live target rows at the same snapshot before applying predicates or LIMIT. Conflict checks and vacuum use the same (indexed tuple, target PK) identity. [Visibility and cleanup](MVCC_STORAGE_SPEC.md#visibility-and-cleanup)

## Byte fixtures

| Input                                                     | Key                                                                                                         |
| --------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| NOT NULL INT 1, single column                             | N `1`                                                                                                       |
| NOT NULL DECIMAL(5,2) 1.50, single column                 | N `1.5`                                                                                                     |
| NOT NULL DECIMAL(16,2) 1.50, single column                | B `96000000000000` (coefficient 150n in seven bytes)                                                        |
| BIGINT -1 normalized bytes                                | `ffffffffffffffff`                                                                                          |
| DATE 2000-01-01 normalized bytes                          | `cd2a0000`, 10957                                                                                           |
| DATETIME 9999-12-31 23:59:59.999999 normalized bytes      | `ff5f73cc0c448403`, 253402300799999999                                                                      |
| TIMESTAMP 1970-01-01 00:00:01.000001 UTC normalized bytes | `41420f0000000000`, 1000001                                                                                 |
| TIME -00:00:01.5 normalized bytes                         | `a01ce9ffffffffff`, -1500000                                                                                |
| YEAR 2024 normalized bytes                                | `e8070000`, int32 2024                                                                                      |
| DECIMAL(5,2) 1.50 normalized bytes                        | `000000000000f83f`, binary64 1.5                                                                            |
| DECIMAL(65,0) 2^53 normalized bytes                       | `00000000000020000000000000000000000000000000000000000000`                                                  |
| NOT NULL DOUBLE 1, single column                          | N `1`                                                                                                       |
| NOT NULL DOUBLE -1, single column                         | N `-1`                                                                                                      |
| NOT NULL DOUBLE -0, single column                         | N `0`                                                                                                       |
| `utf8mb4_0900_bin` `abc` in NOT NULL VARCHAR(4)           | S `abc`, direct                                                                                             |
| `ascii_bin` 17 `a` in NOT NULL VARCHAR(17)                | S `aaaaaaaaaaaaaaaaa`, direct                                                                               |
| `ascii_general_ci` 17 `a` in NOT NULL VARCHAR(17)         | S `AAAAAAAAAAAAAAAAA`, canonical                                                                            |
| (`ab`, `c`), composite NOT NULL VARCHARs                  | B `SHA-256(02000000 6162 01000000 63)` = `60014a36d7b05b0730e42a8b96faa1ffb4bd28469aea4000191179f01561ddb7` |
| (`a`, `bc`), composite NOT NULL VARCHARs                  | B `SHA-256(01000000 61 02000000 6263)` = `47ea6f805c5b663e33012cd34184e1398ad81a0dcea50071346f05d26692e843` |
| (INT 1, INT 2), composite NOT NULL                        | B `SHA-256(01000000 02000000)` = `34fb5c825de7ca4aea6e712f19d439c1da0c92c37b423936c5f618545ca4fa1f`         |
| Nullable INT 1, single column                             | B `SHA-256(01 01000000)` = `b3844634762d8e075473fc1cd774d0f251c6512e27e67e43e7b9ae69efff56f3`               |
| Nullable INT NULL, encoded number PK 10                   | B `SHA-256(00 0000000000002440)` = `5ea33b52c70829dfc2f432df7c3bd4f8505f9fe2d90c2f072ba32228c0515f26`       |
| Nullable INT NULL, unsigned BIGINT PK 2^64−1              | B `SHA-256(00 ffffffffffffffff)` = `9def0fa72f2e47121f76669bb34e840056e33b7cb205287c2e7b765bf6ff0a07`       |
| Nullable VARCHAR `ab`, single column                      | B `SHA-256(01 02000000 6162)` = `50689cfad79bcb0617484629f2d4ea14e2547e22aef83bebda6bdf51e7b963d8`          |

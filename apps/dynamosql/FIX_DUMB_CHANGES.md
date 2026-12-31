# Fix write regressions from 854391d6

Implement these fixes in `apps/dynamosql`. Read the root and package `AGENTS.md` first. Run commands from the package. Source paths below start at `src/lib`. Preserve the synchronous INSERT path, statement-local compilation, lock scheduling, left-to-right evaluation and final-row accounting. Leave native RAW atomic updates alone.

## 1. Keep distinct fractional TIME values distinct

`expression/evaluate.ts#createValueEqual` now delegates storage comparisons to `chooseCompare`. In `expression/value/func_comparison.ts`, both TIME comparisons add `getFraction()` to `getTime()`. Check `types/sql_time.ts` first. Its `getTime()` already includes the fraction, so 0.500 seconds and 1.000 second compare equal. MVCC drops that column from the write in `engine/mvcc/helpers/update_rows.ts#changedRow`. MEMORY can store the new value but miss changed rows and automatic timestamps.

- Compare TIME values once at their stored precision. Fix both affected comparisons, preserving NULL and text fallback behavior. Keep DATE and DATETIME handling separate.
- In `test/mvcc_select/mvcc_boot_typed.sql` use an unused scratch ID and the existing `t TIME(3)` and `dc DECIMAL(30,10)` columns. Start with the following cases. Inspect the row after **each** write. Capture affected and changed counts where available.

```sql
DELETE FROM mvcc_boot.typed WHERE id = 9341.00;
INSERT INTO mvcc_boot.typed (id, t, dc)
VALUES (9341.00, '00:00:00.500', '9007199254740993.0000000000');
UPDATE mvcc_boot.typed SET t = '00:00:01.000' WHERE id = 9341.00;
SELECT t, CAST(dc AS CHAR) FROM mvcc_boot.typed WHERE id = 9341.00;
UPDATE mvcc_boot.typed SET dc = '9007199254740992.0000000000' WHERE id = 9341.00;
SELECT t, CAST(dc AS CHAR) FROM mvcc_boot.typed WHERE id = 9341.00;
DELETE FROM mvcc_boot.typed WHERE id = 9341.00;
```

- Verify the reverse transitions with INSERT ... ON DUPLICATE KEY UPDATE. Include negative fractional times, an equivalent spelling and a direct TIME comparison. In MEMORY use a fixed old ON UPDATE timestamp. A real change advances it and a net-zero assignment leaves it alone.

## 2. Preserve exact MVCC DECIMAL values through assignment and comparison

The two quoted decimals above differ by one but collapse to the same JavaScript Number. Test both directions. Starting with the larger value isolates a missed change. Assigning the larger value also exposes precision loss before change detection.

- Follow `engine/mvcc/insert.ts` and `engine/mvcc/values.ts` for exact input, scale, coefficient and text handling. Reuse this machinery. Preserve valid exact text through `convertAssigned`, chained assignment reads, duplicate updates and the shared UPDATE fallback. Check `update_handler.ts` and `helpers/duplicate_update.ts` for earlier conversion to Number. Preserve strict errors, rounding, overflow and IGNORE behavior.
- Compare final stored decimal values exactly at the declared scale. Keep storage equality independent of the DOUBLE coercion in `chooseCompare`. Use the same rule for automatic timestamps, counts, MVCC changed columns and REPLACE. Keep byte-sensitive text and binary comparisons intact.
- Check an adjacent pair differing only in the tenth fractional digit at a large magnitude, equal values with different trailing zeros, NULL transitions and a change alongside another assigned column. Assert exact returned text, including a later SET item reading the assigned decimal. Verify the indexed row and the primary-key read agree. Avoid comparisons that round both expected and actual values to Number.

## 3. Write only changed RAW attributes

In the read-modify-write fallback in `engine/raw/insert.ts`, every assignment currently populates `entry.changed`. Even `other = other` can overwrite a newer concurrent value. Keep two comparisons separate.

1. For each duplicate input, remember each touched attribute once before its first assignment. Apply assignments in order to `entry.cur`. Compare final values against that input's starting values with the existing RAW equality rules. Count a changed duplicate as two and a no-op as one under the current client flags.
2. For each existing key, keep the original fetched values separately. Build the pending update from attributes whose final values differ from those originals. An unchanged later input must preserve an earlier pending change. A later reversal must remove it. Skip empty updates. Preserve missing attributes, NULL semantics, actual attribute names and pending inserts.

Extend `test/insert/on_duplicate_key_raw.sql` where compatible. Use the existing RAW-only test harness for DynamoSQL-specific cases. Force the fallback with an existing-column reference. Cover a pure no-op, a change then reversal within one input, mixed changed and unchanged attributes, and repeated keys with both a later no-op and a later reversal. Verify persisted rows and per-input totals. In an isolated run check the RAW table's `COUNT_UPDATE` delta in `performance_schema.table_io_waits_summary_by_table`. Expect zero for a batch with no net writes and one for one changed existing key. Use real engines without mocks or call counters.

## 4. Finish the documented zero-date case

Reproduce the non-strict MEMORY examples in `docs/MYSQL_GAPS.md`. A chained read after assigning an invalid DATE sees NULL while `engine/memory/storage.ts#storeCell` stores the zero date. Use the engine's actual conversion rules for the private working row and final comparisons in UPDATE and duplicate updates. Preserve explicit NULL, fractional precision, strict errors and IGNORE. Avoid converting an already converted value again. Test the stored column, a later CONCAT and an unchanged zero date with an automatic timestamp. Update the gap entry only for verified fixes. Keep the separate MVCC zero-date storage limitation documented unless resolved without a storage format change.

## Verification

Add failing SQL cases first. Compare with MySQL using the package harness. Keep fixture cleanup idempotent. Iterate with focused tests and verify the log selected each intended suite.

```sh
npm test -- --grep 'mvcc_boot_typed|mvcc_boot_dup_batch|memory_write_paths|memory_on_update|memory_store_convert|on_duplicate_key_raw|insert_async_cells'
```

Run any additional affected expression and RAW-only tests. At the end run `npm run ts:check && npm run lint`, then `npm test` once and any relevant slow-only coverage. Report before/after values, row counts, RAW write deltas, passing and skipped counts, and any unavailable services or remaining gaps. Keep logs out of git.

# Finish write-path correctness and performance after 33c824d8

Implement the four changes below. Read the root and package `AGENTS.md` first. Run commands in `apps/dynamosql`. Source paths below start at `src/lib`. Keep the existing expression compiler, statement-local reuse, lock fast path and public async interfaces. Leave the parser, SELECT pipeline, lock scheduling and native DynamoDB atomic updates alone.

## Establish a baseline

Record the starting SHA and Node version. Before editing production code, run the following benchmark once. Save the JSON path printed by the runner. Repeat on the finished code with identical settings.

```sh
cases=insert/single_loop,insert/batch_100,insert/batch_1000,insert/on_duplicate_key_update,insert/batch_duplicate_update,insert/replace,update/full_table
npm run bench -- --scenario="$cases" --scale=small --rounds=5
```

The previous run reported 14.1 ms for batch duplicate updates and 39.9 ms for full-table UPDATE. Its sampled full-table heap increase rose from 17.6 to about 57 MB. Measure a fresh baseline. Those numbers came from another run and do not establish the cause.

## 1. Make later assignments read converted values

Start with a MySQL comparison in `test/memory/memory_write_paths.sql`. Check both statements separately. Use fresh starting rows so the old value, raw expression and stored value are all distinguishable.

```sql
CREATE TEMPORARY TABLE carry_test (id INT PRIMARY KEY, v INT, s VARCHAR(20));
INSERT INTO carry_test VALUES (1, 3, 'a'), (2, 4, 'b');
UPDATE carry_test SET v = '007', s = v WHERE id = 1;
SELECT v, s FROM carry_test WHERE id = 1;
INSERT INTO carry_test VALUES (2, 91, 'x')
  ON DUPLICATE KEY UPDATE v = '008', s = CONCAT(v, '/', VALUES(v));
SELECT v, s FROM carry_test WHERE id = 2;
```

Check for `(7, '7')` and `(8, '8/91')` against MySQL. Add equivalent coverage to `test/mvcc_select/mvcc_boot_dup_batch.sql` using `orders.qty` and `orders.name` inside its cleaned scratch range. Include a rounded numeric assignment and a later read after an async operand. Confirm failing cases against the baseline before fixing them.

- In `update_handler.ts::_multipleUpdate`, the working row currently receives the raw expression result. In `helpers/duplicate_update.ts::prepareDuplicateUpdate` both the synchronous and resumed paths do the same. Apply the destination column's write conversion before a subsequent expression reads it. Preserve evaluation order, conversion errors, DEFAULT dependencies, IGNORE, session time zone and strict mode.
- Use the actual engine semantics. MEMORY uses `Storage.storeCell`, MVCC uses `convertAssigned`. See `engine/mvcc/update.ts::singleUpdate` for the order. Avoid converting the same assignment twice or changing how open RAW attributes are represented. Keep incoming `VALUES()` and alias data separate from the working row. Preserve original rows for comparison and other join targets.
- Keep compilation lazy and local to the binding or MVCC planner attempt. Reuse evaluators, evaluate each assignment exactly once, and preserve intermediate errors even if the same column is assigned again.

## 2. Count changes from the final row

Compare the original row to the final converted values of distinct assigned columns. An intermediate difference alone must not count as a change or fire an automatic timestamp. Explicit timestamp assignments still win. Keep matched rows, changed rows and affected rows separate under the existing client flags.

- Inspect the `onUpdateColumns` check in `update_handler.ts`, the sticky `changed` flags in `engine/memory/{update,insert}.ts` and the duplicate fallback in `engine/raw/insert.ts`. In a batch compare each duplicate against the state immediately before that input row. Keep prior pending writes for the same key. Check MVCC's final comparisons before changing them.
- Test `SET v = v + 1, v = v - 1` in UPDATE and ON DUPLICATE KEY UPDATE. Check the stored row, `ROW_COUNT()`, affected rows and changed rows where available. Use an explicit old timestamp on an ON UPDATE column and verify it stays unchanged. Include a real change as a control, and a batch with both outcomes. Avoid sleeps and wall-clock assertions. Preserve the RAW engine's documented limitations.

## 3. Reduce allocations during assignment

The full-table benchmark has one SET item. `_multipleUpdate` currently spreads a whole row even after the last item. The duplicate evaluator also copies the row and rebuilds a source map per assignment.

- Skip carry-forward copies for a single or final assignment. For dependent assignments, initialize one private working row and source map per target row when needed, then update them in place. Never mutate the input, original comparison row or incoming values. Resolve stable column metadata once per binding.
- Resume async evaluation by index without repeated array slices. Keep the synchronous path promise-free. Preserve statement-local evaluation order and avoid shared mutable state between rows or retries.
- Check the measured heap effect. The benchmark samples heap periodically and at completion. Report sampled peak and post-GC retention separately. A higher sampled peak alone does not establish a leak.

## 4. Remove the remaining per-row INSERT await

`insert_handler.ts::evaluateInsertRow` is still async. SET and both VALUES callers still await every row. Keep the outer statement async and dispatch synchronously for ordinary rows, including rows with prior-column references. Await only actual pending work. An unconditional await on a plain object still yields.

Preserve both VALUES forms, SET, REPLACE, implicit defaults, previous-column conversion, mixed sync/async ordering and error timing. Leave INSERT SELECT intact. Add a case to `test/insert/insert_async_cells.sql` with an observable side effect before suspension and a later read proving the side effect ran once. Cover a batch with a synchronous row on each side of the suspended row. Use real SQL and existing fixtures. Do not mock functions or assert timing in tests.

## Verify and report

During iteration run only the relevant subset of the following npm filters. Inspect the printed logs for actual selected tests. Keep fixture cleanup idempotent.

```sh
npm test -- --grep 'memory_write_paths|mvcc_boot_dup_batch|on_duplicate_key_raw|update_default'
npm test -- --grep 'insert_async_cells|insert_subquery_pred|memory_insert_column_ref|memory_insert_default|on_duplicate_alias'
```

Run the final benchmark and use `npm run bench:compare -- <before.json> <after.json>` with the saved paths. Confirm all seven cases did equivalent work. Report median wall time, spread, sampled heap delta and retained memory. Investigate meaningful regressions and keep correctness fixes even if a performance experiment fails.

Run the full gate once after all four steps with `npm run ts:check && npm run lint`, then `npm test`. Run relevant slow-only coverage once at the end if needed. After a failure diagnose the log and rerun affected checks after fixes. Report unavailable services, failures and skips honestly.

In the implementation summary give the observed before/after SQL results, benchmark comparison, verification counts and any outstanding issues. Keep generated logs and benchmark JSON out of git.

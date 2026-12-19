# Test gaps

- Commit failure: if a DynamoDB write fails during `COMMIT` or an implicit commit, the error surfaces to the caller. Triggering that needs a failing DynamoDB, which the test suite cannot inject without mock or test-only code, so the guarantee is not tested.
- `START TRANSACTION` inside an open `START TRANSACTION READ ONLY` transaction. Verified on MySQL 8.4: status stays 0x2003 (read-only is kept). Not tested, because it is an excluded quirk of read-only transactions.
- Autocommit multi-table DELETE races: a concurrent commit to an unrelated row between the DELETE's SELECT and its commit (the one-shot retries with the new head), and a concurrent commit to a matching row after the DELETE's snapshot (`ER_LOCK_DEADLOCK`, no re-run). Both need the other commit to land inside the statement, and no hook-free test can make that happen. The explicit-transaction conflict tests in `test/mvcc_select/mvcc_multi_delete_conflict.test.ts` cover the shared conflict check.

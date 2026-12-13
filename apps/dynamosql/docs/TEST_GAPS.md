# Test gaps

- Commit failure: if a DynamoDB write fails during `COMMIT` or an implicit commit, the error surfaces to the caller. Triggering that needs a failing DynamoDB, which the test suite cannot inject without mock or test-only code, so the guarantee is not tested.
- `START TRANSACTION` inside an open `START TRANSACTION READ ONLY` transaction. Verified on MySQL 8.4: status stays 0x2003 (read-only is kept). Not tested, because it is an excluded quirk of read-only transactions.

# Test gaps

- `SELECT DEFAULT(col)` on a column with `DEFAULT CURRENT_TIMESTAMP` (memory engine) returns NULL, as MySQL 8.4 does. No test covers it. The `DEFAULT()` function is listed as supported in `FUNCTIONS.md`.

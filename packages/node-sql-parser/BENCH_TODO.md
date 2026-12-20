# Make MySQL types and guards match real parser output

Work only in `packages/node-sql-parser`. Start with the [reproduction steps](FAST_PARSER.md). Record evidence in the [checklist](BENCH_TODO_STATUS.md). The priority is correct SQL and a trustworthy public AST. Keep verification changes limited to the failures below. Defer new fast paths, lexer tuning, throughput work and Peggy retirement.

## 1. Reproduce and classify the guard failures

- Expose the existing fixed and generated SQL from `difftest/b1.mts` through `b24.mts` for reuse. Keep seeds and inputs stable. Audit every successful release parse, including fallbacks. Count a failed guard even when Peggy returns an identical tree. The starting sample has 2,757 such failures.
- Group by statement, failing field path and actual shape. Keep a minimal SQL example per group. Separate invalid SQL accepted by both parsers, valid shapes missing from declarations, inconsistent AST construction and tests applying the wrong guard. Tackle shared shapes first.
- Make unexplained failures fail the audit with the SQL, suite, path and a focused rerun. Preserve the original differential, mutation and parser reuse checks. No skipped shared failures, count-based allowances or candidate-derived snapshots.

## 2. Fix the contract one shape at a time

- Write an independent positive and negative test for each group. For disputed syntax use MySQL 8.4 with the relevant SQL mode. Distinguish syntax errors from missing names, execution errors and prepared-statement restrictions. Agreement between the two parsers alone cannot establish validity.
- For invalid syntax, fix the [grammar](pegjs/mysql.pegjs) and any fast path that accepts it. For legitimate output, describe the observed alternatives precisely in [the MySQL declarations](types/mysql.d.ts) and regenerate guards. Test malformed neighbors too. Avoid `any`, catch-all index signatures and broadly optional fields.
- Small AST normalizations are fine where they simplify production or consumption. Check the DynamoSQL expression and statement readers on `master` before changing shapes. Preserve meaning, quoting, public metadata and nested AST traversal. Document any small caller adjustment separately. Keep app changes and structural rewrites out of this branch.
- Preserve raw comparison with an independently built Peggy reference. Review each intentional semantic delta before refreshing. Make the refresh checks below safe before writing any reference files.

## 3. Make verification reproducible and keep the edit loop short

- Fix the build race and the five suites that depend on ignored reports. Use stable workload IDs or small committed regression inputs. Keep the assertions that exercised those inputs.
- Centralize release and reference selection. Remove historical correctness imports and nested projection code. Compare raw results, including errors. Keep `bench/baseline/` exclusively for timing. Prove alternate candidates reach every release check.
- Reject partial reference installations and validate the actual staged ESM artifact. Test both failures in isolation. Preserve rollback, explicit semantic review and repeatable writes.
- Implement the [three verification levels](FAST_PARSER.md#verification-levels). Reuse the existing runner and share builds. Spend the remaining effort on guard coverage. Update the runbook with the commands that shipped.

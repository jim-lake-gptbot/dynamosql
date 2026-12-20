# Final MySQL correctness round before master

**The corpus merge criterion is type correctness.** Every successful `astify()` and `parse().ast` statement must satisfy the parser's declared MySQL AST types. The complete `parse()` result must satisfy its public result type. Once those checks pass, corpus review ends. Application behavior belongs to the application's own suite.

Work exclusively in `packages/node-sql-parser/` on `fast-parser`. Implement optimizer hints, verify the shipped build and run the [type checks](FAST_PARSER.md#corpus-type-check). Complete the [release checklist](BENCH_TODO_STATUS.md). Stop at a readiness report. Leave merging to the maintainer.

Use the existing public declarations and generated guards. Fix incorrectly shaped parser output. If a valid shape is missing from the declarations, isolate the type gap for the separate types effort and keep the failed check visible. Never weaken a guard, skip valid input or change correct SQL to force a pass. Defer optimization until after the merge.

## 1. Support MySQL optimizer hints

- Read the [MySQL 8.4 hint syntax](https://dev.mysql.com/doc/refman/8.4/en/optimizer-hints.html). Add MySQL-specific productions in [mysql.pegjs](pegjs/mysql.pegjs) immediately after SELECT, INSERT, REPLACE, UPDATE and DELETE, before generic whitespace consumes the comment. Cover every statement alternative. Keep ordinary comments, version comments, table index hints and other dialects independent.
- Attach an optional `optimizer_hints` array to the owning statement or SELECT block. Omit the field entirely on unhinted nodes. For example, `/*+ JOIN_PREFIX(a,b) MAX_EXECUTION_TIME(500) */` yields ordered entries `{ name: 'JOIN_PREFIX', args: 'a,b' }` and `{ name: 'MAX_EXECUTION_TIME', args: '500' }`. Normalize names to uppercase. Preserve argument spelling, internal whitespace, quote escapes, query-block references, empty argument lists and order. Parse boundaries with grammar rules that handle quoted delimiters and balanced parentheses. Avoid a global comment scan or naive splitting.
- Support nested SELECTs, CTEs, derived tables, individual UNION branches, INSERT or REPLACE … SELECT and statements inside EXPLAIN. Hints belong to their own blocks. Hint contents must never add tables, columns, placeholders or statements. Preserve ordinary metadata and original source offsets.
- Emit one `/*+ … */` after the owning keyword and before modifiers through [SELECT](src/select.js), [INSERT and REPLACE](src/insert.js), [UPDATE](src/update.js) and [DELETE](src/delete.js). Use one shared formatter. Reject AST payloads containing a comment terminator. Preserve the existing T-SQL `query_hints` output.
- Let the fast parser decline the complete original input to Peggy wherever needed. Prove no fast route drops hints, including AST-only, restarted and nested parses. Never strip hints before parsing. Check duplicates, conflicting or unknown hints, malformed bodies, misplaced comments and unterminated comments against MySQL 8.4. Distinguish SQL rejection from an optimizer warning. Preserve hint intent without implementing optimizer decisions.

## 2. Test parser behavior independently

- Recheck the [syntax cases](BENCH_TODO_STATUS.md#syntax-cases) with independent expectations. Correct shared grammar errors and any fast acceptance that bypasses them. Keep changes MySQL-specific. Check COUNT separately from GROUP_CONCAT because they share an argument rule.
- Cover the [known serialization problems](BENCH_TODO_STATUS.md#existing-round-trip-failures) with focused regression tests per root cause. Keep these parser-specific tests separate from the corpus type check.
- Test parser reuse and recovery, both public APIs, locations, nested scope, multi-statement boundaries and parse → sqlify → parse. Compare meaning and hint ownership after serialization. Diagnose cosmetic quoting or explicit default ordering separately from lost clauses.

## 3. Verify the package

Run the [release build](FAST_PARSER.md#release-build), packed entry point smoke tests and corpus type check. Report build failures, test failures and type failures separately. No corpus output comparison, baseline refresh, historical count requirement, application checks or speed work.

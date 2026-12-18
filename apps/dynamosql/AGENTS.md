# @dynamosql/dynamosql

Core query engine for DynamoSQL. It parses MySQL-compatible SQL and executes it against DynamoDB. The package sits in the `apps/dynamosql` workspace of the monorepo. See the root `AGENTS.md` for monorepo-wide setup.

## Layout

```
apps/dynamosql/
├── src/
│   ├── index.ts              # Public entry point, mysql2/promise-compatible API (default export)
│   ├── callbacks.ts          # Callback (node-mysql style) API, built on index.ts
│   ├── session.ts, pool.ts   # Connection/session handling
│   ├── types.ts, error.ts    # Public types and SQLError
│   ├── constants/            # MySQL constants and system variables
│   ├── lib/
│   │   ├── alter_handler.ts, create_handler.ts, delete_handler.ts, drop_handler.ts
│   │   ├── dynamodb/         # DynamoDB client wrapper
│   │   ├── engine/           # Storage engines: raw (DynamoDB), memory, mvcc, information_schema, performance_schema
│   │   ├── expression/       # Expression evaluation and SQL functions
│   │   └── helpers/          # Shared helpers (ast_helper, sql_conversion, charset, collation, ...)
├── test/                     # Mocha tests (see Testing)
├── examples/query.js         # Example usage
├── dist/                     # Rollup build output (generated, do not edit)
├── eslint.config.mjs         # ESLint config (flat config)
├── rollup.config.mjs         # Build config
├── tsconfig.json
└── .env / .env.example      # AWS and MySQL test settings (never commit real values)
```

Module-level notes:

- `main` in `package.json` points to `dist/dynamosql.js`. Run `npm run build` before consuming the package from outside the workspace.
- Source is TypeScript. Test helpers in `test/` are mixed: `test_client.ts`, `test_session.ts`, `test_sql_helper.ts`, `unit_helper.ts`, plus JS files such as `dynamo.js`, `proxy.js`.
- Every `npm run test*` script writes the full output to `/tmp` and prints the log path plus `SUCCESS <passing>, SKIP: <n>` or `FAIL <failing>/<total>, SKIP: <n>`.

## Commands

Run these from `apps/dynamosql/`:

| Task                                                                           | Command                                                                 |
| ------------------------------------------------------------------------------ | ----------------------------------------------------------------------- |
| Create DynamoDB/MySQL tables                                                   | `npm run test:setup`                                                    |
| Full test run                                                                  | `npm test`                                                              |
| Single test file                                                               | `npm run test:single -- test/select/<file>.test.js`                     |
| Include slow tests                                                             | `npm run test:slow` or `npm run test:single:slow -- <file>`             |
| Type check                                                                     | `npm run ts:check`                                                      |
| Lint                                                                           | `npm run lint` (runs `eslint src test examples --fix`)                  |
| Format (user only; agents never run it)                                        | `npm run pretty`                                                        |
| Build                                                                          | `npm run build`                                                         |
| Export check                                                                   | `npm run test:export:check`                                             |
| Memory engine benchmarks (default: dynamosql-memory, small scale, under 2 min) | `npm run bench -- [--target=mysql-memory] [--scale=...]`                |
| Compare two benchmark runs                                                     | `npm run bench:compare -- <a.json> <b.json>`                            |
| Manual query (MySQL / Dynamo / parse tree)                                     | `npm run query:mysql` / `npm run query:session` / `npm run query:parse` |

After any code change, run `npm run ts:check && npm run lint`, then `npm test`. Run `npm run test:setup` first if table definitions changed.

**HARD RULE: consecutive `npm test` and `npm run test:slow` runs MUST NEVER require `npm run test:setup`.** Every fixture test must be idempotent. For every fixture row it changes, it must unconditionally re-sync that row (delete it, then insert the exact fixture values) so the fixture tables end every run exactly as `test:setup` creates them, whatever earlier or killed runs left behind. A failure that only goes away after `test:setup` is a bug in a fixture test, never an environment problem. Run `test:setup` only when table definitions change or to repair fixtures that are actually wrong, never as a step a test run depends on.

`npm run lint` must always be run before you finish a task. It runs `eslint --fix`, which writes changes to files on disk, so it may reformat files you did not edit. Do not assume files stay unchanged after lint runs; re-read any file before editing it. Never revert those files with git or by hand. Leave every change lint makes, even in files outside your task. The changes `eslint --fix` makes are correct by definition. Never review them, and never mention them in reports.

## Testing Rules

> **MANDATORY: RUN TESTS ONLY THROUGH THE `npm` COMMANDS. NO EXCEPTIONS.**
>
> - Use only `npm test`, `npm test -- --grep '<pattern>'`, `npm run test:slow`, `npm run test:slow -- --grep '<pattern>'`, and the other `npm run test*` scripts listed under Commands.
> - **NEVER** run any script under `scripts/`, `mocha`, `npx mocha`, `tsx`, or any test file directly. **NEVER** set `TEST_RUN_SLOW` or other test environment variables by hand to build your own test command.
> - The npm commands run the spec files in parallel groups across separate processes and DynamoDB namespaces. Running tests any other way runs them serially and is orders of magnitude slower. That wastes the user's time, and it is a failure of the task.
> - If an npm test command errors or seems not to fit, read its `/tmp` log to find out why. **Do not** fall back to running scripts by hand. If no npm command can do what you need, ask the user.
> - This rule applies to subagents too. Every subagent brief that involves running tests must repeat it.

- Test runs always write the complete output to a `/tmp` log file. The terminal shows only the log path and `SUCCESS`/`FAIL`. Use `grep` or `sed` on the log file to find details. Do not pipe the test command itself through a filter.
- Tests run each query against MySQL and DynamoDB and compare the results. A MySQL server must be running and configured in the .env.
- JSON results are compared by parsing both sides with `JSON.parse` and comparing the parsed values with deep equality. Never compare the raw JSON text from MySQL with DynamoSQL output. MySQL point releases can change JSON text formatting (spacing, key order, number rendering), and tests that depend on that text would break without any real behavior change.
- Runtime-dependent values (`@@log_bin`, `@@version`, `@@version_comment`, `@@server_uuid`, connection user, uptime, and similar) must be tested for existence and type only, never for an exact value match. Their values differ between servers and upgrades.
- We are EXPLICITLY NOT trying to match MySQL behavior for JSON key ordering or JSON stringification. MySQL states these are NOT STABLE across versions. Do NOT investigate the exact parameters of key sorting or stringification, EVER.
- DynamoSQL returns DECIMAL values as numbers ON PURPOSE (`decimalNumbers: true`). Every test and the `query:mysql` and `query:session` commands use it. NEVER turn it off for any test, new or existing, unless the user specifically tells you to. Trailing zeros in DECIMAL output (`1.5` vs `1.500`) are NEVER a gap. Never flag, test, document, or fix them.
- Tests need AWS credentials with DynamoDB access, read from the environment or `.env`.
- When asked to write tests, read the implementation first. Test only supported behavior, as defined in [Supported Behavior](#supported-behavior). Cover the full supported behavior of implemented functionality. Test what works and what is supported but broken. Do not add tests for unsupported behavior, even when DynamoSQL matches MySQL. Tests must fail when the implemented behavior differs from MySQL. Pass and fail results are both acceptable; coverage is the goal.
- When doing generic work implementing SQL Functions, DO NOT TEST SQL parse failure edge cases where MySQL returns ER_PARSE_ERROR. That error is not behavior end users depend on, so skip it in most cases.
- Matching MySQL's behavior for illegal statements is not a goal. Parse errors (ER_PARSE_ERROR) are not a hard requirement, and neither are other errors for invalid statements, such as ER_CANT_REOPEN_TABLE. Treat these as the same kind of case as parse errors: skip them unless there is a specific reason to test them.
- Error messages do not need to match MySQL's text exactly. Error codes should match MySQL exactly for valid statements, except where the difference is a design choice.
- DynamoSQL does not produce warnings. Never emit, store, or return a warning. In non-strict mode, apply MySQL's result silently. In strict mode, throw the error code MySQL raises, even where MySQL's code is named `WARN_*` (for example 1264 and 1265).
- Raw engine design choices are documented in `../../RAW_ENGINE.md`.
- Memory engine design gaps are documented in `../../MEMORY_ENGINE.md`.
- The memory engine should not have design gaps in general.
- The memory engine backs both `TEMPORARY` tables and `ENGINE=MEMORY` tables, and both must behave identically. Its reference behavior is MySQL InnoDB, NOT the MySQL MEMORY engine. Never copy MySQL MEMORY engine limits, such as rejecting TEXT, BLOB, or JSON columns (`ER_TABLE_CANT_HANDLE_BLOB`), fixed-length row storage, or the lack of transactions. Test memory-engine behavior with `TEMPORARY` tables (InnoDB by default in MySQL) whenever the behavior can be tested that way. `ENGINE=MEMORY` tests are still allowed, but if MySQL's MEMORY engine behaves differently from InnoDB for a case, test that case with a `TEMPORARY` table instead.
- NEVER write a test that mocks, stubs, wraps, spies on, or replaces any function, method, or client, and never count calls or record call arguments. This includes wrapping `queryQL`, `transactionQL`, or any DynamoDB method to count calls. Such a test pins implementation details, so it fails when the implementation changes and proves nothing about behavior. Any mocked or stubbed test needs the user's explicit approval in the current conversation. Without that approval, do not write one. Normal tests are SQL comparison tests against MySQL. For DynamoSQL-only features, write unit tests through the normal session API (`createConnection`, `query`) against the real engines, and assert only observable outcomes (results, errors, stored data).
- Mocha timeout is 15 seconds per test.
- NEVER run the same test command back to back, during development or to check stability. The only allowed repeat is in the final verification before reporting: rerun once, only if the measured time came in slower than expected, to compare against a baseline. A time within normal variance is never rerun.
- `npm test` and `npm run test:slow` run spec files in parallel groups listed in `scripts/run-test-groups.sh`; `npm run test:serial` and `npm run test:slow:serial` run everything in one process. A new `.test.js`/`.test.ts` file must be added to exactly one group there; both commands fail before running anything if a spec file is in no group. Pick `free` only if it touches no `_dynamodb` table, `mvcc_boot` table, lock, global variable, or namespace listing, and gives its databases unique names. A new slow file that creates its own raw or mvcc tables and reads no fixtures goes in a `slow_jobs` entry, which runs it in its own DynamoDB namespace. New `.sql` files in an already-registered spec need nothing.
- NEVER put a test in the slow suite if it can run in the fast suite against the pre-existing fixture tables (`test/setup/setup.sql`, `test/setup/setup_mvcc.sql`). DML, SELECT, index, constraint and error behavior on mvcc and raw tables all belong in the fast suite: use the `mvcc_boot` tables (see `test/mvcc_select/`) or the raw fixtures, with scratch key ranges that each `.sql` file deletes before it writes. If no existing table fits, ask the user before adding one to `test:setup`. The slow suite is a last resort, only for DDL verification and behavior that is impossible to test against fixtures (storage layout, vacuum, concurrency, namespace-level state).
- Any test that creates a raw (`_dynamodb`) table, via `.sql` files, `runDynamoTests`, or hand-written `.test.ts`/`.test.js`, MUST be marked slow so it only runs under `TEST_RUN_SLOW`. Raw `CREATE`/`DROP TABLE` takes 4-12 seconds per statement and dominates suite time. Pass `true` as the fourth `runTests` argument, `slow: true` to `runDynamoTests`, or skip in `before` when `TEST_RUN_SLOW` is unset. `TEMPORARY` and memory-engine tables are not raw tables. The default `npm test` must stay under about 1 minute.
- Test directories: `select/`, `insert/`, `update/`, `delete/`, `replace/`, `join/`, `expression/`, `ddl/`, `memory/`, `client_opts/`, `unit_misc/`, `setup/`.
- Each feature directory holds `.sql` query files and `.test.js` or `.test.ts` files that compare results. Follow the pattern of the neighboring tests.
- Before each `runTests` suite runs, `test/test_sql_helper.ts` sets the same session `sql_mode` on both MySQL and DynamoSQL: `STRICT_TRANS_TABLES,STRICT_ALL_TABLES,NO_ZERO_IN_DATE,NO_ZERO_DATE,ERROR_FOR_DIVISION_BY_ZERO,TRADITIONAL,NO_ENGINE_SUBSTITUTION`. Test SQL therefore runs in strict mode unless a statement changes `sql_mode` itself. Manual `query:mysql` and `query:session` runs do not set this, so they use the server default (MySQL 8.4 defaults to strict).
- `runTests` defaults to `allowedErrors: 'NONE'`, so any statement that errors on either engine fails. Put statements that are specifically testing error cases in a `<name>_error.sql` file registered with `allowedErrors: 'SAME_CODE'`, which requires both engines to fail with the same error code.
- Raw-engine behavior that MySQL cannot run with the same SQL (for example `SET v = v + 1` or `SET v = 'string'` on a JSON non-key column, which MySQL rejects) belongs in `test/raw_only/*.sql`, registered with `runDynamoTests` from `test/test_dynamo_sql_helper.ts`. These statements run only against DynamoSQL. Each one must succeed, and every `assert_*` column must be true in every returned row; zero rows fail. Keep the shared MySQL-and-raw `.sql` files to SQL that runs identically on both engines.
- Run a subset of tests by name with `npm test -- --grep 'pattern'`. Most tests come from `.sql` files: each statement in a `.sql` file becomes a test case titled with the statement text. Do not guess test file names for these. Search by a fragment of the SQL text instead, for example `npm test -- --grep 'JSON_ARRAY'`. Avoid `npm run test:single`. Very few `.test.js` files exist, so only use it when you have confirmed a specific `.test.js` or `.test.ts` file exists.
- DOUBLE and FLOAT precision, scale, display width and decimals are deprecated in MySQL 8.4. They are never a gap, and must never be calculated, tested or recorded. Every DOUBLE is a plain DOUBLE and every FLOAT a plain FLOAT. `FLOAT(p)` is the only precision form that remains, and it is normalized to FLOAT or DOUBLE at CREATE/ALTER TABLE and CAST.
- To run a subset of queries from one `.sql` file, almost always use `npm test -- --grep <sql file name>`, for example `npm test -- --grep temp_keyless_error.sql`. The file name is part of the suite title, so this runs the whole file, including its setup and teardown statements, which is what you want. A statement fragment runs only the matching statements. It skips setup such as `CREATE DATABASE`, `USE`, and `CREATE TEMPORARY TABLE`, so later statements can fail or pass for reasons unrelated to the change.
- For development, use all three manual query commands on the same SQL. Use `npm run query:mysql` for the MySQL result, `npm run query:session` for the DynamoSQL engine result, and `npm run query:parse` for the parse tree that the engine receives. When a query fails, run `npm run query:parse` first. If the tree is correct, the gap is in the engine. If the parser rejects the SQL or returns a wrong tree, the gap is in the parser. Use these to compare the outputs before writing a test.

## Streaming Design

The entire point of the query engine is its async iterator, end to end. Rows flow through the pipeline as `AsyncIterable` batches, and each stage consumes its input as it arrives.

- A violation of the iterator is allowed only for correctness, and never as a shortcut that makes all queries slower (PESSIMAL).
- When a stage must buffer rows, it buffers only the rows it needs. A window function collects only the particular window it needs (its partition and frame), never the whole result set, because many windows do not need the entire scope.
- Without a window function, the select pipeline must not add any row collection of its own. Collection comes only from clauses that require it, such as GROUP BY, aggregates, and ORDER BY.

## Code Conventions

### Types

- Valid column/value types include `longlong`, `double`, `string`, `date`, `datetime`, `time`, `number`, `buffer`, and others defined in `src/types.ts`.
- `number` maps to MySQL's NEWDECIMAL (0xf6) and is used for decimal literals.
- Never use `newdecimal` as a type name. Use `number`.

### Where functions live

- Comparison operators and `NULLIF`: `src/lib/expression/compare.ts`. Reuse `_convertCompare()` for type coercion. It converts to numbers when either operand is numeric and to strings otherwise.
- String functions: `src/lib/expression/func_string_basic.ts`, `func_string_advanced.ts`, `func_string_encoding.ts`.
- Math functions: `src/lib/expression/func_math_basic.ts`, `func_math_advanced.ts`.
- Date and time functions: `src/lib/expression/func_date_basic.ts`, `func_date_calc.ts`, `func_time.ts`, `interval.ts`.
- Miscellaneous functions: `src/lib/expression/func_misc.ts`.
- Other function groups: `func_comp.ts`. Check its contents before adding to it.
- Function registry: `src/lib/expression/functions.ts`. Register every new function there.

### Reuse existing helpers

- Do not write new conversion helpers. Use `String()` for basic string conversion and `convertString()` from `src/lib/helpers/sql_conversion.ts` for temporal types.
- A `MysqlType` never implies a JavaScript value type, and a value's JavaScript type never implies a `MysqlType`. A `VARBINARY` value can be a `string`. Converting a value for no reason is always disallowed.
- Temporal types (SQLDate, SQLDateTime, SQLTime) need the existing helpers. Do not handle them ad hoc.
- Use the comparison and conversion logic in `compare.ts` rather than re-implementing it.

### General patterns

- NEVER write one-line functions. A one-line function never reduces code lines, so the ideal code uses as few lines as possible. A one-line function with no logic is a complete waste in all cases.
- Exception: one-line exported functions are allowed when they fulfil an external contract (such as a registry entry with a fixed signature) and only delegate to a shared helper with constant arguments.
- Inline any function that has only one caller. Extract a helper only when at least two call sites exist now or the function is recursive. Do not design shared code for possible future use. Extract it when a change adds a second caller.
- After the code is written, verified, and finished, re-read the changed code for every function invoked in only one place. Decide for each one whether it should be inlined. A single-caller helper that adds no reuse or recursion is wrong and must be inlined before the work is reported as complete.
- Round float arguments used as counts, positions, or lengths with `Math.round()`.
- Every function that does IO (DynamoDB), waits, polls, sleeps or acquires a lock takes a required `signal: AbortSignal` and passes it on (`{ abortSignal }` on every SDK send, the signal on every sleep). Check it only at those points: before IO, per page, and per wait or poll iteration. Synchronous code and async loops that only transform rows in memory take no signal and do no checks.
- A statement's abort or timeout never rolls back an explicit transaction. Only the aborted statement's effects are discarded, and the transaction stays open, as in MySQL and InnoDB. Under autocommit, the aborted statement's transaction is detached from the session before control returns to the caller, so the next statement starts a fresh transaction, and the detached transaction is rolled back once the statement's work has settled. An aborted statement can never start or join a transaction. Otherwise, rollback runs only for the transaction object the statement captured at its start, and only if the session still holds it. Releasing the session rolls back everything. A request that was in flight at abort has an unknown outcome and gets no cleanup. It is left to vacuum. A catch block rethrows the original error unchanged.
- Cleanup that runs after the statement has returned (started with `void`) uses `NEVER_ABORT` from `src/tools/never_abort.ts`. It never uses the statement signal or an `AbortSignal.timeout`. It runs to completion and only logs errors, because anything it misses is redone later.
- Import directly from the defining module. Do not add unnecessary re-export chains.
- Never use non-null assertions (`!`), in source, tests, or generators, under any circumstance.
- Never run Prettier in any form: not `npm run pretty`, not `prettier --check`, not `prettier --write`, not `npx prettier`. Formatting is left to the user. Never format code by hand for any reason, and never ask a subagent to. When the user runs `npm run pretty`, it writes changes to files on disk, so do not assume files stay unchanged. Never revert those changes.
- Never comment on code being reformatted by lint or Prettier, in reports or anywhere else.
- ESLint enforces Unix line endings.

### Raw engine

- The raw engine never screens, filters, or hides anything. It lists and exposes every DynamoDB table in the namespace exactly as DynamoDB returns it, including tables owned by other engines, such as mvcc system and data tables. Never add name-based filtering to raw.
- `_dynamodb` always resolves to the raw engine and `information_schema` always resolves to the information_schema engine. No memory or mvcc table can exist in either database.

### Comments

- No file-level comments.
- No function or method comments, except on the true external interface (exports of `src/index.ts` and other public API).
- Do not add comments that restate what the code clearly does.
- If the code is non-obvious, rename variables or functions to make it clear before adding a comment.
- If a comment is still needed, keep it to one concise line.
- Never write comments about the history of the code or tell stories about past changes.

## Dependencies

Production:

- `@aws-sdk/client-dynamodb` (AWS SDK v3 DynamoDB client)
- `node-sql-parser` (SQL parsing)
- `sql-escaper` (string escaping, same package mysql2 uses)

Development:

- `@dynamosql/lint` (shared lint config), `prettier`
- `mysql2` (reference MySQL client for comparison tests)
- Test tooling (`mocha`, `tsx`, `dotenv`) comes from the workspace root.

## Supported Behavior

Supported behavior is what the four support docs state as supported:

- `../../SQL_GRAMMAR.md`: SQL syntax.
- `../../FUNCTIONS.md`: SQL functions.
- `../../INFORMATION_SCHEMA.md`: which `information_schema` tables and columns are implemented.
- `../../PERFORMANCE_SCHEMA.md`: which `performance_schema` tables and columns are implemented.

A behavior is supported only when one of these four docs states it as supported. Anything they do not state is unimplemented or out of scope, not supported. Do not treat a behavior as supported because it exists in the code or matches MySQL.

`../../RAW_ENGINE.md` and `../../MEMORY_ENGINE.md` are errata, not support docs. They list where the raw and memory engines differ from MySQL 8.4 (raw) or design gaps (memory). Behavior they do not list matches MySQL. They do not decide whether a behavior is supported.

## Gap Documents

- `docs/PARSER_TODO.md` holds only parser-grammar mismatches: real MySQL 8.4 syntax that node-sql-parser's MySQL grammar rejects or misparses. Add one concise line per mismatch. Do not put parser issues in `docs/MYSQL_GAPS.md`.
- `docs/MYSQL_GAPS.md` holds behavior gaps. A gap is a query that DynamoSQL rejects or returns differently from MySQL 8.4, when the behavior is supported under [Supported Behavior](#supported-behavior). Record the query, the MySQL result, and the DynamoSQL result.
- BEFORE adding a MYSQL_GAPS entry, READ `../../QUERY_ERATA.md` and check that the difference is not already listed there. Errata entries are deliberate design decisions or unfixable differences (non-deterministic column choice, AVG precision, lock placement, UPPER/LOWER special-character mapping). Do not add a gap for a difference the errata covers. If the errata seems to cover it only partly, ask the user before adding the gap.
- DynamoSQL supports a deliberately smaller set of character sets and collations than MySQL. This is a design decision, NEVER a gap. Differences that come only from that set (row counts or contents of `SHOW CHARACTER SET`, `SHOW COLLATION`, `information_schema.CHARACTER_SETS` / `COLLATIONS`, or a charset or collation MySQL has and DynamoSQL does not) must never be recorded in any gap document, tested, or fixed.
- JavaScript and MySQL disagree on many Unicode edge cases: case mapping, multi-character expansion (`ß` vs `ss`), `localeCompare` ordering, and accent handling. Do NOT spend time chasing these. Before testing a Unicode or collation edge case, check `../../QUERY_ERATA.md`. If the case is already listed there, do not test it again. Move on to common, realistic cases. Do not write tests for these exotic edge cases.
- Never write a test that pins DynamoSQL's output for a difference listed in `../../QUERY_ERATA.md`. That covers values chosen by `ANY_VALUE()` or a non-aggregated column, `JSON_STORAGE_SIZE()` values beyond their sign, JSON integers outside ±2^53 − 1, and the undecided entries such as `SOUNDEX` on non-ASCII letters. `QUERY_ERATA.md` is end-user documentation, so keep testing and process guidance out of it.
- The exact name of an unaliased expression column (`SELECT 1+1`, `SELECT true`, `SELECT CONCAT( 'a' ,'b')`) can differ from MySQL in spacing and capitalization. This is expected behavior, NOT a gap or a bug. Never record it in any gap document, and never fix it. A test of an unaliased expression must write the expression in the exact spacing and capitalization that DynamoSQL produces (for example `1 + 1`, `TRUE`).
- A difference is a gap only when the input is well-formed and MySQL's behavior on it is documented. A difference on malformed input is never a gap. Do not add it to `docs/MYSQL_GAPS.md`.
- Anything not supported under [Supported Behavior](#supported-behavior) is UNIMPLEMENTED or out of scope, not a gap. Do not record it in `docs/MYSQL_GAPS.md`.
- `docs/TEST_GAPS.md` holds supported statements that match MySQL 8.4 but have no test. When you find one, add it there instead of leaving it untested.
- "Fix the gaps" never authorizes implementing an unsupported (❌) feature. List those separately as unsupported and ask before building them.
- `SQL_GRAMMAR.md` holds only positive support statements. A ✅ row's notes name test files and, where needed, a scope such as "Memory engine". Never put parser limits, rejections, `PARSER_TODO.md` references or implementation details in it. Put an unsupported variant of a ✅ form on its own ❌ row with empty notes.
- A wrong or missing type in `packages/node-sql-parser/types/mysql.d.ts` is a parser gap, even for unsupported features. Log one line in `docs/PARSER_TODO.md`. Never edit that file or cast around it (including `String(x)` casts). Remove the feature that depends on it, its tests and its ✅. Where the types are correct, narrow with `if`, `in` or type guards. Exception: when the task is working inside `packages/node-sql-parser`, fix the problems and remove finished items from `PARSER_TODO.md` instead of logging.
- Memory engine AUTO_INCREMENT is a plain per-table counter (generated value = counter, then ++; an explicit value >= counter sets counter = value + 1). Never replicate InnoDB internals such as block reservation, id release or rollback fixups. Drop tests that only show those details.
- Do not fix, test or log dates before 1000-01-01 (year 0 and similar). The year-0 difference is in `../../QUERY_ERATA.md`.

## Notes

- NEVER look at the `apps/server` package for any reason: not to read, search, edit, test, or take context from it.
- NEVER start a command in the background and then sleep or poll in the foreground to wait for it. Run commands synchronously and read their output. Background runs gain nothing here and waste time.
- NEVER run any command for more than 30 minutes. Do not start a background process to get around this limit. If a task seems to need more than 30 minutes, ASK the user first.

- The agent ALWAYS has DynamoDB access. Use the settings in `.env` (including `AWS_REGION`) for all development, testing, and investigation. Do not assume DynamoDB is unavailable, and do not report it as unavailable without checking `.env` first.
- The agent ALWAYS has MySQL access too, using the `DB_*` settings in `.env`. Never complain about a missing environment or say tests cannot be run because of it.
- AWS credentials come from the SDK default chain (`AWS_REGION`, `AWS_ACCESS_KEY_ID`, `AWS_SECRET_ACCESS_KEY`, or `~/.aws/credentials`).
- DynamoDB tables are created in the `_dynamodb` database namespace on the MySQL side.
- Build output in `dist/` is generated. Do not edit it by hand. Do not revert `dist/` changes with git just because you ran `npm run build`; keep the regenerated output so it matches the source.

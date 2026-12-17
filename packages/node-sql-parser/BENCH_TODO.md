# Next round for the MySQL fast parser

**Start with the [T26 review](BENCH_TODO_STATUS.md#t26-review).** The measured speedup is 11.72×. This round should establish which parser is right, fix confirmed errors and add tests that keep the fixes. A smaller count of Peggy differences alone earns no credit.

## 1. Reproduce the differences

Use Node 24 in `packages/node-sql-parser`. Run `npm ci` on a fresh checkout. Rebuild after source changes.

```sh
node bench/manifest.mjs verify
npm run build
node difftest/replay-t15.mjs
node difftest/replay-t22.mjs
node difftest/replay-t26.mjs --all
```

The [T26 diagnostic](difftest/replay-t26.mjs) compares the two public APIs with frozen Peggy. It reports 114 distinct inputs on `d48360c`. It prints the first differing path per API and a summary per group. Without `--all` it prints at most three examples per group. Its exit status only tells you whether the diagnostic ran. **Do not make zero differences its target.**

## 2. Decide cases with MySQL 8.4

Read [the application instructions](../../apps/dynamosql/AGENTS.md). From `apps/dynamosql`, use the configured MySQL 8.4 test instance. Start with these probes.

```sh
npm run query:mysql -- 'SELECT VERSION(), @@session.sql_mode, @@character_set_connection, @@collation_connection'
npm run query:mysql -- 'SELECT -0x01, -0b11, +0x01'
npm run query:mysql -- "SELECT '-1' LIKE -0x01, '0' LIKE -0x01"
npm run query:mysql -- "SELECT '0' LIKE -0x01 + 1"
npm run query:mysql -- "SELECT '0' LIKE (-0x01 + 1)"
```

Record the exact statement, server version, mode, result and field names or error code. Match the test helper's session mode when reproducing app behavior. Manual queries use the server default. Apply any session setup in the same connection. Keep negative probes separate so one error cannot mask a later result.

Compare `npm run query:parse -- "$sql"` and `npm run query:session -- "$sql"` for the same supported SQL. Verify the app loads the rebuilt candidate. Inspect the package's `parse` result separately for metadata. Use temporary tables in a test schema with the required columns and rows for DDL and DML. A missing column, duplicate name or invalid default can fail after parsing. Distinguish syntax, name resolution, execution and package-only metadata. If MySQL is unavailable, record pending probes and continue independent work. Do not mark unrun queries verified.

### Work in this order

- [ ] **Signed literals and LIKE (60).** Inspect `parseLikeRight` and `parseLikeOperand` in `src/mysql-fast/expressions.ts` and `like_op_right` in `pegjs/mysql.pegjs`. MySQL's [grammar](https://github.com/mysql/mysql-server/blob/8.4/sql/sql_yacc.yy#L10211) takes a `simple_expr` after LIKE and allows [unary minus](https://github.com/mysql/mysql-server/blob/8.4/sql/sql_yacc.yy#L10377). For `SELECT '-1' LIKE -0x01`, expect one negated hex literal and no implicit alias. Peggy splits off `x01` in the unaliased example. Test signed and unsigned hex and bit forms, NOT LIKE, explicit aliases, trailing arithmetic with and without parentheses, and AND/OR boundaries separately. Keep SOUNDS LIKE separate. Do not accept every tail because the first operand is valid.
- [ ] **CHANGE identifiers (45).** In `alter.ts` and `ALTER_CHANGE_COLUMN`, compare `ALTER TABLE t CHANGE column1 y INT` with explicit `CHANGE COLUMN`, quoted identifiers and `column9x`. Peggy rejects the first and can shorten the latter to `9x`. Create a fresh temporary table with the exact old name for each case. Use `SHOW CREATE TABLE` after the change. Assert the entire old name, keyword presence, new definition, suffix and ordered metadata. Check adjacent keyword rules for the same boundary problem.
- [ ] **Quoted alias (9).** In `insert.ts`, compare the SELECT alias rewrite with entries appended by ON DUPLICATE KEY UPDATE. The alias `` `null` `` can collide with the unqualified-column marker. All nine ASTs match. MySQL cannot specify the package's `columnList`. Preserve Peggy's ordered metadata here unless a separately justified API change is needed. Test an ordinary alias, unqualified references, duplicate entries and `VALUES(a)`. A narrow decline is reasonable if it preserves correct SQL behavior.
- [ ] **Recheck T22 agreements.** Audit F1–F3 in the [log](BENCH_TODO_STATUS.md). Start with `SELECT '1' LIKE 0b01` and unparenthesized arithmetic. Check escape decoding with a legal VARCHAR default and `HEX()` on a defaulted row. Compare quoted window keys using rows that distinguish a constant from a column, with ANSI_QUOTES off. Record which previous declines concealed Peggy errors. Do not undo all 509 changes together.

## 3. Implement and prove the decisions

- [ ] Fix each confirmed parser bug at the grammar or token boundary. Preserve correct fast results. Check the editable Peggy fallback on the same input, including a forced fallback such as location-enabled parsing. Avoid a query changing meaning when an unrelated unsupported clause triggers fallback. Keep the pinned build untouched. Record any remaining route inconsistency explicitly.
- [ ] Add failing regression tests before fixing each case. For an intentional divergence record exact SQL, options, server evidence, old Peggy outcome, expected candidate outcome and reason. Assert the expected AST and metadata independently of Peggy. Check nearby controls, both public APIs, source and release builds, mutation isolation and reuse. Integrate those assertions into `npm run difftest`. Keep strict Peggy comparisons elsewhere. No broad exclusion by production, string prefix or exception type.
- [ ] Repair the generator in `difftest/b77.mts`. Its low-bit sampling produced no extra AND predicates in 400 generated joins. Reuse the seeded generator from `b79.mts` or enumerate a small matrix. Assert coverage of extra predicates, distinct column names, optional AS, intermediate joins and ON presence. Report unique inputs and handled counts per shape.
- [ ] Run [all package checks](FAST_PARSER.md#running-the-checks). Preserve the frozen oracle, baseline bundle, manifest, corpus, caller and timed loop. If a verified correction changes a frozen outcome, report the raw failing ID and expected change separately. Leave the strict benchmark result visible. Never regenerate the oracle to turn it green.

## 4. Measure and hand off

- [ ] Repeat the [five-pair benchmark](FAST_PARSER.md#measuring-speed) on the final build with `npm run bench:time -- --passes-per-sample 2`. Report raw Peggy differences, MySQL-confirmed corrections, metadata changes and unresolved cases separately. Record hashes, checks, fast hits, paired ratios, ms/pass, drift and the first remaining failure in the log. Keep 10× as the target.
- [ ] Only after the correctness work, remeasure first declines and recoverable time. If still dominant, investigate grouped derived tables and UNION inside derived tables one at a time. Check table and column snapshots at each join boundary. Treat 12× as a stretch goal. X1 and X2 already measured the fallback experiments. Revisit them only with a new hypothesis.

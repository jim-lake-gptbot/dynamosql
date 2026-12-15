# MySQL fast parser: how to test it

The MySQL entry point tries a hand-written TypeScript parser first and falls back to the Peggy grammar for anything it does not handle. A change is acceptable only if it meets two conditions:

1. **Output is identical** to the original parser, including ASTs, `tableList`, `columnList`, key order, `undefined` versus missing properties and every error field.
2. **It is faster**, measured as a paired timing run against the original build.

## How it works

- `src/mysql-fast.ts` exports `wrapMysql(peggyParse)`. The wrapper calls `tryFast(input, parseOptions)`. If that returns the `UNSUPPORTED` sentinel, the wrapper calls the Peggy `parse` with the original arguments.
- `src/mysql-fast/` holds the grammar. `parser.ts` is its public entry and re-exports the rest:

  | File | Contents |
  | --- | --- |
  | `scanner.ts` | Lazy tokenizer (`lexToken`), one token per call, including `@name` and `@@name` variable tokens with dotted members, and lowercase `0x..`, `0b..`, `X'..'`, `x'..'`, `b'..'` and `B'..'` literals (uppercase `0X` and `0B` decline, since MySQL reads them as column names) |
  | `tokens.ts` | `TokenStream` (on-demand buffer) and token helpers |
  | `context.ts` | `ParseContext`: per-call state (tokens, position, `columnList`, decline info) |
  | `ast.ts` | AST node and result types, `NO_MATCH`, compile-time shape checks against `types/mysql.d.ts` |
  | `constants.ts` | Keyword, function and CAST target tables. `SIMPLE_FUNCTIONS` lists the ordinary function names, 143 in all (the generic call form, from ABS to YEAR). Names with their own Peggy rule (TRIM, POSITION, CONVERT, TIMESTAMPDIFF, USER, EXTRACT) are not listed |
  | `expressions.ts` | Operator precedence chain (the entry `parseExpression` parses one unary operand and returns it when the next token cannot extend any level; otherwise `climbFrom` runs each level's loop innermost first, which builds the same tree as the nested levels; a leading NOT takes the nested path), predicates, primaries, column refs, `@` and `@@` variables (Peggy's `var` node; declines `COLLATE` after one and the system-variable forms Peggy rejects), and the right operand of `+` and `-` (INTERVAL with `^`, `*`, `/`, DIV, MOD and `\|\|` after it) |
  | `functions.ts` | Ordinary functions, aggregates, CAST (targets CHAR, SIGNED, UNSIGNED, DECIMAL, DATE, DATETIME, DOUBLE, TIME and JSON, with TIME(n), DATETIME(n) up to 6 and the other plain sizes), CASE, INTERVAL expr unit (the 20 canonical units only), and DATE_ADD, DATE_SUB, ADDDATE and SUBDATE with a bare INTERVAL second argument |
  | `select.ts` | Projection (with DISTINCT, DISTINCTROW and ALL), a sole derived table `FROM (SELECT ...) alias` (alias with or without AS; the inner select may itself be a sole derived table, up to three wrappers deep, and otherwise is plain, with no joins or table aliases; shares the outer column list as Peggy does), FROM with table aliases and `[INNER \| LEFT [OUTER] \| RIGHT [OUTER] \| CROSS] JOIN` (ON, USING with plain or backtick names, or no ON for INNER and CROSS), a derived table as a JOIN operand `JOIN (SELECT ...) [AS] alias [ON expr]` (the last FROM item only; the inner select is plain, with the same shape rules as the sole derived table; USING, LEFT and RIGHT without ON, a comma after it, and a derived table after a comma decline; a derived alias that collides with another FROM name declines), and a parenthesized join group as a JOIN operand `JOIN (t1 [join] t2 [ON|USING ...]) [ON expr]` (plain tables only, two or more, no alias inside the group, no nested group; a comma inside a group declines unless the comma has ON; a derived table after a group declines), WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, list metadata, entry point. Declines NATURAL, STRAIGHT_JOIN, LATERAL, index hints, PARTITION, comma joins after a join, and alias names that map to two tables |
  | `ddl.ts` | `DROP TABLE [TEMPORARY] [IF EXISTS] name[, name...] [RESTRICT | CASCADE]`; `DROP {DATABASE | SCHEMA} [IF EXISTS] name` (one bare name; declines TEMPORARY, `name` in backticks is handled, a second name, CASCADE and `db.name`) |
  | `create.ts` | `CREATE [TEMPORARY] TABLE [IF NOT EXISTS] [db.]tbl [AS] SELECT ...` (CTAS), and `CREATE [TEMPORARY] TABLE [IF NOT EXISTS] [db.]tbl (column definitions) [ENGINE [=] name]` by dispatch to `create-table.ts`. The select is the plain select `select.ts` accepts and must end the statement. `CREATE {DATABASE | SCHEMA} [IF NOT EXISTS] [db.]name` and `CREATE [UNIQUE] INDEX name [USING BTREE|HASH] ON [db.]tbl (col [ASC|DESC], ...) [USING ...]` by dispatch to `create-db-index.ts`. Declines IGNORE/REPLACE, LIKE, a parenthesized select (`AS (SELECT ...)`), a trailing semicolon, database options, qualified or prefix-length index columns, FULLTEXT/SPATIAL, and index options (VISIBLE, COMMENT, KEY_BLOCK_SIZE, ALGORITHM, LOCK) |
  | `create-table.ts` | Column definitions for CREATE TABLE: types INT, DECIMAL, BIGINT, DOUBLE, TINYINT, SMALLINT, MEDIUMINT, INTEGER, FLOAT, VARCHAR, CHAR, TEXT, DATETIME, DATE, JSON, BOOLEAN, with their sizes and UNSIGNED where Peggy allows it. Options NOT NULL, NULL, DEFAULT (quoted string or plain integer), AUTO_INCREMENT, PRIMARY KEY, UNIQUE [KEY], each at most once. Table-level `PRIMARY KEY (cols)`. Table option `ENGINE [=] name`. Declines every other type, option, and index form (KEY, INDEX, CHECK, REFERENCES, CHARACTER SET, and so on) |
  | `show.ts` | `SHOW [FULL] {COLUMNS \| FIELDS} FROM [db.]tbl [{FROM \| IN} db] [LIKE 'pat' \| NOT LIKE 'pat' \| WHERE expr]`, then end of input. Declines other SHOW forms, table aliases, IN directly after COLUMNS, ESCAPE, non-string LIKE patterns, adjacent strings, a trailing `;`, and a db name that is not a plain word (backtick form) |
  | `insert.ts` | `INSERT [LOW_PRIORITY \| HIGH_PRIORITY \| DELAYED \| QUICK] [IGNORE] [INTO] tbl [(cols)] VALUES (expr, ...)[, (...)] [ON DUPLICATE KEY UPDATE col = expr [, ...]]`; `INSERT [IGNORE] [INTO] tbl SET col = expr [, ...] [ON DUPLICATE KEY UPDATE ...]`; `REPLACE [LOW_PRIORITY \| DELAYED] [INTO] tbl [(cols)] VALUES (...)` and `REPLACE ... SET`. `VALUES(col)` is a function call only inside ODKU and SET values. Declines the `AS new` row alias, qualified columns in ODKU and SET, `ON DUPLICATE UPDATE`, SELECT, PARTITION, VALUE, ROW(), table aliases, column refs in VALUES rows, and width mismatches |
  | `update.ts` | `UPDATE tbl SET col = expr [, col = expr]* [WHERE expr] [ORDER BY ...] [LIMIT ...]`. The table is `name` or `db.name`. Each SET column is unqualified. Column references may be qualified only by the table name. Declines LOW_PRIORITY, QUICK, IGNORE, table aliases, multi-table forms, a qualified SET column, a table named by an Object.prototype member, and a trailing `;` |
  | `delete.ts` | `DELETE FROM tbl [WHERE expr] [ORDER BY ...] [LIMIT ...]`. The table is `name` or `db.name`. Column references may be qualified only by the table name. Declines QUICK, LOW_PRIORITY, IGNORE, PARTITION, USING, table aliases, the target-list form, a table named by an Object.prototype member, and a trailing `;` |
  | `misc.ts` | `USE db`, `SET [GLOBAL \| SESSION \| LOCAL \| PERSIST \| PERSIST_ONLY] name = expr [, ...]`, `START TRANSACTION` with READ ONLY, READ WRITE or WITH CONSISTENT SNAPSHOT modes, `BEGIN [WORK]`, and `COMMIT`/`ROLLBACK [WORK] [TO [SAVEPOINT] name]`. Accepts `@` and `@@` variables as SET targets (declining a scope before one, and the forms Peggy rejects). Declines SET NAMES, CHARACTER SET, TRANSACTION, PASSWORD, ROLE, DEFAULT, `:=`, ON/OFF values, a READ ONLY and READ WRITE conflict, AND CHAIN, and a trailing `;` |
  | `number.ts`, `reserved-words.ts` | Numeric literal shapes, MySQL reserved words |

  Grammar functions take the `ParseContext` as their first argument. Keep all state on it: no module-level mutable state and no per-call closures, because this is a hot path. `expressions.ts` and `functions.ts` call back into each other through `ParseContext.parseExpr`, which avoids an import cycle.
- The wrapper is installed in two places: `src/parser.all.js` (full bundle and the source test hook) and the MySQL virtual module in `rollup.config.js` (the single-dialect `build/mysql.*` bundles). A change to one usually needs the other.
- The fast path must decline, never guess. It returns `UNSUPPORTED` on any token, option or shape it has not been checked against Peggy. It must also decline on anything Peggy would reject, so Peggy produces the error. A fast-path success on input Peggy rejects is a bug.
- The fast path declines batches, location-enabled parses and non-default `parseOptions`.

## The reference

The original parser is stored as `bench/baseline/mysql.mjs`. It is the unmodified build of revision `8764fcb`. `bench/baseline/identity.json` records its SHA-256 (`10816231…4729`), and every driver run checks it. The original oracle (raw `astify` output for every corpus call) is committed as `bench/baseline/oracle-baseline.jsonl.gz`. It is unpacked into `bench-results/` when missing. Never regenerate either one from a candidate build.

The corpus is every SQL input in the DynamoSQL tests: 631 files and 25,610 calls, 7 of them rejections. `bench/manifest.mjs` loads it, and its identity is pinned in `bench/manifest.identity.json`.

## Running the checks

Run everything from `packages/node-sql-parser`:

```sh
npm ci
npm run build            # eslint, strict tsc on the fast path (tsconfig.src.json), rollup
npm run test:only        # mocha suite on the source grammar hook (1,756 passing, 1 pending)
npm run test:types:mysql # regenerates the shape guards, runs the type tests (1,094 pass)
npm run difftest         # differential tests, see below
npm run bench:gates      # whole-corpus correctness gates, see below
```

All five must pass for a change to be acceptable. `npm run build` must come first, because the gates test `build/mysql.mjs`.

### Differential tests (`npm run difftest`)

These run `difftest/slice1.mts`, `b1.mts`, `b2.mts`, `b3.mts`, `b4.mts`, `b5.mts`, `b6.mts`, `b7.mts`, `b8.mts`, `b9.mts`, `b10.mts`, `b11.mts`, `b12.mts`, `b13.mts`, `b14.mts`, `b15.mts`, `b16.mts`, `b17.mts`, `b18.mts`, `b19.mts`, `b20.mts`, `b21.mts`, `b22.mts`, `b23.mts` and `b24.mts` and `b25.mts` with tsx. `b25.mts` covers INSERT ... ON DUPLICATE KEY UPDATE (1 to 3 assignments, `VALUES(col)` and arithmetic and CONCAT around it, IGNORE, with and without INTO, backticks and `db.tbl`), INSERT ... SET (with IGNORE, INTO, LOW_PRIORITY and ODKU), REPLACE VALUES and SET, and DROP DATABASE and DROP SCHEMA with and without IF EXISTS, with near misses (missing `=`, trailing comma, `ON DUPLICATE KEY` without UPDATE, `ON DUPLICATE UPDATE`, `SET` with nothing after it, `DROP DATABASE IF d`, `DROP DATABASE` alone, the `AS new` alias, a trailing `;`, and CASCADE); `b24.mts` covers hex and bit literals (`0x..`, `X'..'`, `b'..'`, `0b..`, and their negated forms) and CAST to DATETIME(n) and JSON in select lists, WHERE, function arguments, INSERT VALUES, CTAS and arithmetic, with near misses (`0x`, `0xZ`, `X'4'`, `X'GG'`, `b'102'`, `0b`, `0b2`, `DATETIME(7)`, `DATETIME()`, `JSON(1)`, `JSON ARRAY`, and a trailing `;`). `b23.mts` covers the 113 ordinary function names added to `SIMPLE_FUNCTIONS`: select lists, WHERE, ORDER BY, GROUP BY, HAVING, JOIN ON, CTAS, INSERT VALUES and UPDATE SET, with each name in several casings, arities, nested calls and clauses, and near misses (a space before the parenthesis, an unclosed paren, a trailing comma, OVER, COLLATE, a trailing `;`, and bare names). `b22.mts` covers parenthesized join groups as a JOIN operand: inner JOIN, LEFT, RIGHT, CROSS, comma and USING forms inside the group, outer ON or USING or none, CTAS, backticks and db-qualified names, followed by WHERE, ORDER BY, GROUP BY, LIMIT, a further join or a comma, with near misses (single-table and empty groups, trailing commas, a group alias, a nested group, a derived table after a group, NATURAL and LATERAL, a trailing `;`, and an ON-less LEFT or RIGHT). `b21.mts` covers nested derived tables (a sole derived table inside a sole derived table, up to three wrappers, in plain SELECT and CTAS, with clauses at each level, aliases with and without AS, and near misses such as a missing alias, unbalanced parens, nested joins and comma lists, LATERAL, a trailing `;`, and a nested derived JOIN operand). `b20.mts` covers CREATE DATABASE and CREATE SCHEMA (with IF NOT EXISTS, `db.name`, backticks, and reserved and dual-prefixed names) and CREATE [UNIQUE] INDEX (with casing, whitespace, comments, backticks, 1 to 4 columns, ASC/DESC, USING before or after the column list, and `db.tbl`), with near misses (missing name, missing ON, empty or trailing-comma column lists, missing parens, prefix lengths, FULLTEXT, index options, `CREATE DATABASE IF EXISTS`, trailing `;`, and trailing tokens). `b18.mts` covers USE db, SET assignments with each scope, comma lists, and literal, identifier and expression values, plus START TRANSACTION modes, BEGIN [WORK], and COMMIT/ROLLBACK [WORK] [TO [SAVEPOINT] name], with casing, whitespace, backticks and near misses (missing value or `=`, trailing tokens, SET alone, USE alone, START alone, COMMIT AND CHAIN, SET NAMES, `:=`, and a trailing `;`). `b19.mts` covers `@name` and `@@name` variables: select lists (with and without alias), WHERE, ORDER BY, GROUP BY, HAVING, function arguments, CAST, CASE, INSERT VALUES, UPDATE SET, CTAS, JOIN ON and derived tables, plus SET targets, with near misses (`:=`, `@@a.b.c`, scopes before a variable, `COLLATE`, and `@` with no name or with a quoted name). `b5.mts` also checks bare names that start with DUAL (`dualas`, `dualx`, `DUAL_t`), which the baseline rejects in any table reference; the fast path declines those in SELECT/JOIN, UPDATE, DELETE, SHOW and DROP and CTAS FROM, and accepts them in INSERT and CREATE TABLE, where the baseline accepts them too. `b17.mts` covers INTERVAL: the right operand of `+` and `-` with `^`, `*`, `/`, DIV, MOD and `||` after it, in select lists, WHERE, ORDER BY, GROUP BY, JOIN ON, CTAS, UPDATE SET and INSERT VALUES, and DATE_ADD, DATE_SUB, ADDDATE and SUBDATE with any casing, with near misses (a leading INTERVAL, missing or unknown units, plural and alias units, quoted units, `1DAY`, OVER, `1 * INTERVAL`, and trailing tokens). `b16.mts` covers CAST(expr AS TIME) and CAST(expr AS TIME(n)) in select lists, WHERE, ORDER BY, GROUP BY, HAVING, JOIN ON and derived tables, with near misses (TIME(1,2), TIME(), TIMESTAMP, bad sizes, ARRAY, charsets, missing AS, and trailing tokens). `b15.mts` covers double-quoted string literals as general primary expressions: SELECT list items (with and without AS, and parenthesized), WHERE, HAVING, JOIN ON, GROUP BY, ORDER BY, function arguments, UPDATE SET and WHERE, DELETE WHERE, INSERT VALUES, and derived tables. Near misses include COLLATE suffixes, adjacent literals, `_charset"x"` and `N"x"` forms, LIKE with ESCAPE, and non-ASCII text. `b14.mts` covers CAST targets: CHAR(n), DECIMAL(p[,s]), DOUBLE [PRECISION], SIGNED and UNSIGNED [INTEGER], DATE and DATETIME in select lists, WHERE, ORDER BY, GROUP BY, HAVING, JOIN ON and derived tables, with near misses (charsets, BINARY, ARRAY, bad sizes, and JSON, YEAR, FLOAT which decline). `b12.mts` covers a derived table as a JOIN operand in plain SELECT and in CREATE TABLE ... AS SELECT: INNER, LEFT, RIGHT and CROSS JOIN with ON, bare JOIN without ON, the AS and no-AS alias forms, outer clauses, and near misses (USING, LEFT or RIGHT without ON, a second derived operand, a join after the derived operand, comma forms, expression subqueries, and the parenthesized CTAS form with a derived join). `b11.mts` covers DELETE FROM: the single-table form with WHERE, ORDER BY and LIMIT (plain, `, m`, and OFFSET forms), db-qualified and backtick names, qualified column references that name the table, and near misses (QUICK, LOW_PRIORITY, IGNORE, PARTITION, USING, aliases, the target list, and a trailing `;`). `b10.mts` covers UPDATE: one to three SET items, WHERE, ORDER BY and LIMIT, and near misses (LOW_PRIORITY, IGNORE, QUICK, aliases, multi-table forms, qualified SET columns, and a trailing `;`). `b9.mts` covers SHOW [FULL] COLUMNS|FIELDS: FROM and IN database forms, LIKE and NOT LIKE, WHERE expressions with qualified and Object.prototype names, and near misses (table aliases, extra FROM, backtick database names, a trailing `;`, ESCAPE, non-string LIKE, and other SHOW forms). `b8.mts` covers CREATE TABLE column definitions: each supported type with and without sizes, option order and casing, table-level PRIMARY KEY, ENGINE, comments and backticks, and near misses (trailing or missing commas, unclosed parens, duplicate PRIMARY KEY, keyword prefixes, and index forms). `b7.mts` covers CREATE TABLE ... AS SELECT: TEMPORARY, IF NOT EXISTS, optional AS, db-qualified and backtick names, inner selects with joins, derived tables and clauses, and near misses. `b5.mts` covers joins, aliases, USING, qualified names, and join near misses. `b6.mts` covers the derived table form, its alias forms, the outer clauses it allows, and near misses. `b13.mts` covers ordinary function names in the simple-function list (ABS through SUBSTRING_INDEX, including COLLATION, COERCIBILITY, HEX, JSON_ARRAY, JSON_EXTRACT, LEFT, MOD, REPEAT, SIGN, CONCAT_WS and FROM_UNIXTIME): select lists, WHERE, ORDER BY, GROUP BY, CTAS and JOIN ON, plus near misses (wrong arity, empty calls, a space before the parenthesis, a trailing `;`, OVER, COLLATE after a call, and JSON_VALUE, which keeps its own Peggy rule and stays declined). Each script bundles the current `src/mysql-fast.ts` on the fly, so it never tests a stale build. Each one runs generated valid and near-miss inputs plus corpus statements through both the fast path and the baseline:

- A handled result must equal Peggy's result exactly, compared with an encoder that keeps key order and `undefined`.
- An input Peggy rejects must be declined.
- Every handled result must pass the runtime shape guard generated from `types/mysql.d.ts` (`test/types/mysql/types.guard.ts`). A violation means the fast path is wrong or the type is wrong. Inputs where Peggy's own output fails the guard are logged to `difftest/types-issues.json`, but the fast path must still equal Peggy.
- The scripts also check `parse` and `astify`, `trimQuery: false`, a success then failure then success sequence, and mutation of a returned object followed by another parse.

Each script exits non-zero on any mismatch. Save a minimized form of each mismatch you find under `difftest/regressions/`.

When you add a new production, extend the differential with generated inputs for it. Include valid forms and near misses: casing, whitespace and comments, escapes, keyword prefixes, missing delimiters, extra tokens and operator precedence.

### Whole-corpus gates (`npm run bench:gates`)

`bench/gates.mjs` runs four checks and writes every output to `bench-results/run-<timestamp>/`. It exits 1 on any failure.

| Check | Requirement |
| --- | --- |
| Oracle compare (`bench/mysql.mjs --compare`) | 0 differing IDs; 25,603 successes and 7 rejections |
| Error semantics (`bench/investigation/task15-semantics.mjs`) | `identical == variants == 115990`. Covers error `name`, `message`, `location`, `found` and ordered `expected` |
| Edge cases, candidate and baseline | `expectMismatches` 0, `reusedVsFreshDiffering` 0, shared state passed, identical outcomes by ID |

Pass `--candidate-build <file.mjs>` to test a bundle other than `build/mysql.mjs`.

## Measuring speed

Time only on an otherwise idle machine. Do not build, test or profile at the same time.

```sh
npm run bench:time       # 5 fresh paired worker processes, writes bench-results/timing-<timestamp>.json
```

Report the median of the paired ratios and their range. On the 2-CPU development machine, running the baseline against itself gave ratios from 0.877 to 1.130, so a gain inside that band is not established. If a sample is shorter than 500 ms, add `--passes-per-sample` to the whole run. `target.met` in the timing JSON is true only at 10x with zero oracle differences.

Use the driver for whole-pass numbers and for the cost of declines. The in-process scripts load both bundles into one process, which distorts fallback timing. They are valid only for handled-versus-Peggy ratios:

```sh
node_modules/.bin/tsx difftest/time-handled.mts   # speedup on the calls the fast path handles
node_modules/.bin/tsx difftest/reasons.mts        # first decline reason per call, weighted by baseline time
```

Use `reasons.mts` to choose the next production to implement. It ranks the declined work by baseline milliseconds.

## Results so far

Corpus coverage: 21,368 of 25,610 calls handled (declined baseline time about 1,220 ms per pass, from `reasons.mts`). Gates all pass (0 differing IDs, semantics 115,990/115,990, 1,756 unit tests passing).

Paired timing, 5 fresh worker pairs: baseline 6,051.0 ms/pass, candidate 1,433.0 ms/pass, median ratio 4.24x (4.159 to 4.298). Handled work is 26.2x faster than Peggy (`time-handled.mts`). The 10x target is not met. Earlier steps: 1.26x, 1.51x, 1.70x, 2.19x, 2.37x, 3.62x, 3.82x, 4.00x. `BENCH_TODO_STATUS.md` has the full history and the remaining-decline table, and `BENCH_TODO.md` has the plan.

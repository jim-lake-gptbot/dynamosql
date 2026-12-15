# MySQL fast parser: how to test it

The MySQL entry point tries a hand-written TypeScript parser first and falls back to the Peggy grammar for anything it does not handle. A change is acceptable only if it meets two conditions:

1. **Output is identical** to the original parser, including ASTs, `tableList`, `columnList`, key order, `undefined` versus missing properties and every error field.
2. **It is faster**, measured as a paired timing run against the original build.

## How it works

- `src/mysql-fast.ts` exports `wrapMysql(peggyParse)`. The wrapper calls `tryFast(input, parseOptions)`. If that returns the `UNSUPPORTED` sentinel, the wrapper calls the Peggy `parse` with the original arguments.
- `src/mysql-fast/` holds the grammar. `parser.ts` is its public entry and re-exports the rest:

  | File | Contents |
  | --- | --- |
  | `scanner.ts` | Lazy tokenizer (`lexToken`), one token per call |
  | `tokens.ts` | `TokenStream` (on-demand buffer) and token helpers |
  | `context.ts` | `ParseContext`: per-call state (tokens, position, `columnList`, decline info) |
  | `ast.ts` | AST node and result types, `NO_MATCH`, compile-time shape checks against `types/mysql.d.ts` |
  | `constants.ts` | Keyword, function and CAST target tables |
  | `expressions.ts` | Operator precedence chain, predicates, primaries, column refs |
  | `functions.ts` | Ordinary functions, aggregates, CAST, CASE |
  | `select.ts` | Projection (with DISTINCT, DISTINCTROW and ALL), a sole derived table `FROM (SELECT ...) alias` (alias with or without AS; the inner select is plain, with no derived table, joins or table aliases; shares the outer column list as Peggy does), FROM with table aliases and `[INNER \| LEFT [OUTER] \| RIGHT [OUTER] \| CROSS] JOIN` (ON, USING with plain or backtick names, or no ON for INNER and CROSS), a derived table as a JOIN operand `JOIN (SELECT ...) [AS] alias [ON expr]` (the last FROM item only; the inner select is plain, with the same shape rules as the sole derived table; USING, LEFT and RIGHT without ON, a comma after it, and a derived table after a comma decline; a derived alias that collides with another FROM name declines), WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, list metadata, entry point. Declines NATURAL, STRAIGHT_JOIN, LATERAL, index hints, PARTITION, comma joins after a join, and alias names that map to two tables |
  | `ddl.ts` | `DROP TABLE [TEMPORARY] [IF EXISTS] name[, name...] [RESTRICT | CASCADE]` |
  | `create.ts` | `CREATE [TEMPORARY] TABLE [IF NOT EXISTS] [db.]tbl [AS] SELECT ...` (CTAS), and `CREATE [TEMPORARY] TABLE [IF NOT EXISTS] [db.]tbl (column definitions) [ENGINE [=] name]` by dispatch to `create-table.ts`. The select is the plain select `select.ts` accepts and must end the statement. Declines IGNORE/REPLACE, LIKE, a parenthesized select (`AS (SELECT ...)`), and a trailing semicolon |
  | `create-table.ts` | Column definitions for CREATE TABLE: types INT, DECIMAL, BIGINT, DOUBLE, TINYINT, SMALLINT, MEDIUMINT, INTEGER, FLOAT, VARCHAR, CHAR, TEXT, DATETIME, DATE, JSON, BOOLEAN, with their sizes and UNSIGNED where Peggy allows it. Options NOT NULL, NULL, DEFAULT (quoted string or plain integer), AUTO_INCREMENT, PRIMARY KEY, UNIQUE [KEY], each at most once. Table-level `PRIMARY KEY (cols)`. Table option `ENGINE [=] name`. Declines every other type, option, and index form (KEY, INDEX, CHECK, REFERENCES, CHARACTER SET, and so on) |
  | `show.ts` | `SHOW [FULL] {COLUMNS \| FIELDS} FROM [db.]tbl [{FROM \| IN} db] [LIKE 'pat' \| NOT LIKE 'pat' \| WHERE expr]`, then end of input. Declines other SHOW forms, table aliases, IN directly after COLUMNS, ESCAPE, non-string LIKE patterns, adjacent strings, a trailing `;`, and a db name that is not a plain word (backtick form) |
  | `insert.ts` | `INSERT [LOW_PRIORITY \| HIGH_PRIORITY \| DELAYED \| QUICK] [IGNORE] [INTO] tbl [(cols)] VALUES (expr, ...)[, (...)]`. Declines ODKU, SELECT, SET, REPLACE, PARTITION, VALUE, ROW(), table aliases, column refs in VALUES, and width mismatches |
  | `update.ts` | `UPDATE tbl SET col = expr [, col = expr]* [WHERE expr] [ORDER BY ...] [LIMIT ...]`. The table is `name` or `db.name`. Each SET column is unqualified. Column references may be qualified only by the table name. Declines LOW_PRIORITY, QUICK, IGNORE, table aliases, multi-table forms, a qualified SET column, a table named by an Object.prototype member, and a trailing `;` |
  | `delete.ts` | `DELETE FROM tbl [WHERE expr] [ORDER BY ...] [LIMIT ...]`. The table is `name` or `db.name`. Column references may be qualified only by the table name. Declines QUICK, LOW_PRIORITY, IGNORE, PARTITION, USING, table aliases, the target-list form, a table named by an Object.prototype member, and a trailing `;` |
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

These run `difftest/slice1.mts`, `b1.mts`, `b2.mts`, `b3.mts`, `b4.mts`, `b5.mts`, `b6.mts`, `b7.mts`, `b8.mts`, `b9.mts`, `b10.mts`, `b11.mts`, `b12.mts`, `b13.mts`, `b14.mts` and `b15.mts` with tsx. `b15.mts` covers double-quoted string literals as general primary expressions: SELECT list items (with and without AS, and parenthesized), WHERE, HAVING, JOIN ON, GROUP BY, ORDER BY, function arguments, UPDATE SET and WHERE, DELETE WHERE, INSERT VALUES, and derived tables. Near misses include COLLATE suffixes, adjacent literals, `_charset"x"` and `N"x"` forms, LIKE with ESCAPE, and non-ASCII text. `b14.mts` covers CAST targets: CHAR(n), DECIMAL(p[,s]), DOUBLE [PRECISION], SIGNED and UNSIGNED [INTEGER], DATE and DATETIME in select lists, WHERE, ORDER BY, GROUP BY, HAVING, JOIN ON and derived tables, with near misses (charsets, BINARY, ARRAY, bad sizes, and JSON, YEAR, FLOAT which decline). `b12.mts` covers a derived table as a JOIN operand in plain SELECT and in CREATE TABLE ... AS SELECT: INNER, LEFT, RIGHT and CROSS JOIN with ON, bare JOIN without ON, the AS and no-AS alias forms, outer clauses, and near misses (USING, LEFT or RIGHT without ON, a second derived operand, a join after the derived operand, comma forms, expression subqueries, and the parenthesized CTAS form with a derived join). `b11.mts` covers DELETE FROM: the single-table form with WHERE, ORDER BY and LIMIT (plain, `, m`, and OFFSET forms), db-qualified and backtick names, qualified column references that name the table, and near misses (QUICK, LOW_PRIORITY, IGNORE, PARTITION, USING, aliases, the target list, and a trailing `;`). `b10.mts` covers UPDATE: one to three SET items, WHERE, ORDER BY and LIMIT, and near misses (LOW_PRIORITY, IGNORE, QUICK, aliases, multi-table forms, qualified SET columns, and a trailing `;`). `b9.mts` covers SHOW [FULL] COLUMNS|FIELDS: FROM and IN database forms, LIKE and NOT LIKE, WHERE expressions with qualified and Object.prototype names, and near misses (table aliases, extra FROM, backtick database names, a trailing `;`, ESCAPE, non-string LIKE, and other SHOW forms). `b8.mts` covers CREATE TABLE column definitions: each supported type with and without sizes, option order and casing, table-level PRIMARY KEY, ENGINE, comments and backticks, and near misses (trailing or missing commas, unclosed parens, duplicate PRIMARY KEY, keyword prefixes, and index forms). `b7.mts` covers CREATE TABLE ... AS SELECT: TEMPORARY, IF NOT EXISTS, optional AS, db-qualified and backtick names, inner selects with joins, derived tables and clauses, and near misses. `b5.mts` covers joins, aliases, USING, qualified names, and join near misses. `b6.mts` covers the derived table form, its alias forms, the outer clauses it allows, and near misses. `b13.mts` covers ordinary function names in the simple-function list (ABS through SUBSTRING_INDEX, including COLLATION, COERCIBILITY, HEX, JSON_ARRAY, JSON_EXTRACT, LEFT, MOD, REPEAT, SIGN, CONCAT_WS and FROM_UNIXTIME): select lists, WHERE, ORDER BY, GROUP BY, CTAS and JOIN ON, plus near misses (wrong arity, empty calls, a space before the parenthesis, a trailing `;`, OVER, COLLATE after a call, and JSON_VALUE, which keeps its own Peggy rule and stays declined). Each script bundles the current `src/mysql-fast.ts` on the fly, so it never tests a stale build. Each one runs generated valid and near-miss inputs plus corpus statements through both the fast path and the baseline:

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

Corpus coverage: 14,866 of 25,610 calls handled (declined baseline time 2,745 ms per pass). Gates all pass (0 differing IDs, semantics 115,990/115,990, 1,756 unit tests passing).

Paired timing, 5 fresh worker pairs: baseline 6,060 ms/pass, candidate 2,772.5 ms/pass, median ratio 2.19x (2.147 to 2.286). The 10x target is not met. Earlier steps: 1.26x, 1.51x, 1.70x. `BENCH_TODO_STATUS.md` has the full history and the remaining-decline table, and `BENCH_TODO.md` has the plan.

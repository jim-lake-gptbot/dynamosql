# MySQL fast parser: how to test it

The MySQL entry point tries a hand-written TypeScript parser first and falls back to the Peggy grammar for anything it does not handle. A change is acceptable only if it meets two conditions:

1. **Output is identical** to the original parser, including ASTs, `tableList`, `columnList`, key order, `undefined` versus missing properties and every error field.
2. **It is faster**, measured as a paired timing run against the original build.

For the next implementation session, start with [the 4w regressions](BENCH_TODO.md). See [T7 and the remaining costs](BENCH_TODO_STATUS.md) for benchmark results.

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
  | `select.ts` | Projection (with DISTINCT, DISTINCTROW and ALL), a sole derived table `FROM (SELECT ...) alias` (alias with or without AS; the inner select may itself be a sole derived table, up to three wrappers deep, and otherwise is plain, with no joins or table aliases; shares the outer column list as Peggy does), FROM with table aliases and `[INNER \| LEFT [OUTER] \| RIGHT [OUTER] \| CROSS] JOIN` (ON, USING with plain or backtick names, or no ON for INNER and CROSS), a derived table as a JOIN operand `JOIN (SELECT ...) [AS] alias [ON expr]` (the last FROM item only; the inner select is plain, with the same shape rules as the sole derived table; USING, LEFT and RIGHT without ON, a comma after it, and a derived table after a comma decline; a derived alias that collides with another FROM name declines), and a parenthesized join group as a JOIN operand `JOIN (t1 [join] t2 [ON\|USING ...]) [ON expr]` (plain tables only, two or more, no alias inside the group, no nested group; a comma inside a group declines unless the comma has ON; a derived table after a group declines), WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, list metadata, entry point. Declines NATURAL, STRAIGHT_JOIN, LATERAL, index hints, PARTITION, comma joins after a join, and alias names that map to two tables |
  | `ddl.ts` | DROP TABLE, including temporary tables and optional IF EXISTS, and DROP DATABASE or SCHEMA with a single bare name |
  | `create.ts` | CREATE TABLE with column definitions or a SELECT body. Supports one level of parentheses around a simple SELECT. Dispatches database and index forms to `create-db-index.ts` |
  | `create-db-index.ts` | CREATE DATABASE or SCHEMA and CREATE INDEX, including UNIQUE, plain column names, ASC or DESC and BTREE or HASH |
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

Run these commands from `packages/node-sql-parser` on Node 24.

```sh
npm ci
node bench/manifest.mjs verify
npm run build            # eslint, strict tsc on the fast path (tsconfig.src.json), rollup
npm run test:only        # mocha suite on the source grammar hook (1,756 passing, 1 pending)
npm run test:types:mysql # regenerates the shape guards, runs the type tests (1,094 pass)
npm run difftest         # differential tests, see below
npm run bench:gates      # whole-corpus correctness gates, see below
```

The build and all four test commands must pass for a change to be acceptable. `npm run build` must come first, because the gates test `build/mysql.mjs`.

### Differential tests (`npm run difftest`)

The `difftest` script in `package.json` runs the TypeScript suites with tsx. They cover generated inputs, near misses and selected corpus statements. The source fast path is bundled on demand. Public API checks also use the release build, so rebuild after changes.

Apply these checks to each production.

- A handled result must equal Peggy's result exactly, compared with an encoder that keeps key order and `undefined`.
- An input Peggy rejects must be declined.
- Every handled result must pass the runtime shape guard generated from `types/mysql.d.ts` (`test/types/mysql/types.guard.ts`). A violation means the fast path is wrong or the type is wrong. Inputs where Peggy's own output fails the guard are logged to `difftest/types-issues.json`, but the fast path must still equal Peggy.
- Check `parse` and `astify`, `trimQuery: false`, a success then failure then success sequence on the candidate, and mutation of a returned object followed by another parse.

Each script exits non-zero on any mismatch. Save a minimized form of each mismatch you find under `difftest/regressions/`.

When you add a new production, extend the differential with generated inputs for it. Include valid forms and near misses: casing, whitespace and comments, escapes, keyword prefixes, missing delimiters, extra tokens and operator precedence.

### Whole-corpus gates (`npm run bench:gates`)

`bench/gates.mjs` runs four checks and writes every output to `bench-results/run-<timestamp>/`. It exits 1 on any failure.

| Check | Requirement |
| --- | --- |
| Oracle compare (`bench/mysql.mjs --compare`) | 0 differing IDs, 25,603 successes and 7 rejections |
| Error semantics (`bench/investigation/task15-semantics.mjs`) | `identical == variants == 115990`. Covers error `name`, `message`, `location`, `found` and ordered `expected` |
| Edge cases, candidate and baseline | `expectMismatches` 0, `reusedVsFreshDiffering` 0, shared state passed, identical outcomes by ID |

Pass `--candidate-build <file.mjs>` to test a bundle other than `build/mysql.mjs`.

## Measuring speed

**Known T7 issue.** On a clean checkout, the driver unpacks the baseline oracle with `counts: null` and timing fails before the first pass. The [4w checklist](BENCH_TODO.md) describes the pending repair and its verification.

Time only on an otherwise idle machine. Do not build, test or profile at the same time.

```sh
npm run bench:time       # 5 fresh paired worker processes, writes bench-results/timing-<timestamp>.json
```

Report `speedup` (baseline median of process medians divided by candidate median of process medians) alongside the paired median and range. The driver uses `speedup` for the 10× threshold. On the 2-CPU development machine, running the baseline against itself gave ratios from 0.877 to 1.130, so a gain inside that band is not established. If a sample is shorter than 500 ms, add `--passes-per-sample` to the whole run. `target.met` in the timing JSON is true only at 10x with zero oracle differences.

Use the driver for whole-pass speed. Loading both builds in one process can distort fallback timing. Use the following diagnostics for handled speed and for ranking unsupported work.

```sh
node_modules/.bin/tsx difftest/time-handled.mts   # speedup on the calls the fast path handles
node_modules/.bin/tsx difftest/reasons.mts        # first decline reason per call, weighted by baseline time
```

At T7, `reasons.mts` splits counts by reason and token and prints the top 40. Group all declines by reason before choosing a production. Check [the milestone log](BENCH_TODO_STATUS.md) for the measured distribution.

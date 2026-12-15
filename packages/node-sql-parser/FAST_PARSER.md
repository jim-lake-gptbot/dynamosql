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
  | `select.ts` | Projection (with DISTINCT, DISTINCTROW and ALL), FROM, WHERE, GROUP BY, HAVING, ORDER BY, LIMIT, list metadata, entry point |
  | `ddl.ts` | `DROP TABLE [TEMPORARY] [IF EXISTS] name[, name...] [RESTRICT | CASCADE]` |
  | `insert.ts` | `INSERT [LOW_PRIORITY \| HIGH_PRIORITY \| DELAYED \| QUICK] [IGNORE] [INTO] tbl [(cols)] VALUES (expr, ...)[, (...)]`. Declines ODKU, SELECT, SET, REPLACE, PARTITION, VALUE, ROW(), table aliases, column refs in VALUES, and width mismatches |
  | `number.ts`, `reserved-words.ts` | Numeric literal shapes, MySQL reserved words |

  Grammar functions take the `ParseContext` as their first argument. Keep all state on it: no module-level mutable state and no per-call closures, because this is a hot path. `expressions.ts` and `functions.ts` call back into each other through `ParseContext.parseExpr`, which avoids an import cycle.
- The wrapper is installed in two places: `src/parser.all.js` (full bundle and the source test hook) and the MySQL virtual module in `rollup.config.js` (the single-dialect `build/mysql.*` bundles). A change to one usually needs the other.
- The fast path must decline, never guess. It returns `UNSUPPORTED` on any token, option or shape it has not been checked against Peggy. It must also decline on anything Peggy would reject, so Peggy produces the error. A fast-path success on input Peggy rejects is a bug.
- The fast path declines batches, location-enabled parses and non-default `parseOptions`.

## The reference

The original parser is committed as `bench/baseline/mysql.mjs`. It is the unmodified build of revision `8764fcb`. `bench/baseline/identity.json` records its SHA-256 (`10816231…4729`), and every driver run checks it. The original oracle (raw `astify` output for every corpus call) is committed as `bench/baseline/oracle-baseline.jsonl.gz`. It is unpacked into `bench-results/` when missing. Never regenerate either one from a candidate build.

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

All five must pass before a change is committed. `npm run build` must come first, because the gates test `build/mysql.mjs`.

### Differential tests (`npm run difftest`)

These run `difftest/slice1.mts`, `b1.mts`, `b2.mts`, `b3.mts` and `b4.mts` with tsx. Each script bundles the current `src/mysql-fast.ts` on the fly, so it never tests a stale build. Each one runs generated valid and near-miss inputs plus corpus statements through both the fast path and the baseline:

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

At commit `3ea4ce5`, the fast path handled 4,433 of 25,610 corpus calls (16.6% of baseline time) and ran 27x faster than Peggy on them. The whole corpus was 1.26x faster (paired median, range 1.151 to 1.280). Non-SELECT statements are 50.5% of the remaining baseline time. `BENCH_TODO_STATUS.md` has the full history and the remaining-miss table, and `BENCH_TODO.md` has the plan.

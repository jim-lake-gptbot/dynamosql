# MySQL parser acceptance checklist

**Open at `03bdfd0`.** The old corpus passed despite the missing DELETE target type. The generated leading-verb tests also missed hints inside WITH. Complete the [work order](BENCH_TODO.md) using the [runbook](FAST_PARSER.md). Record the candidate SHA or build hash, Node version and results here. Keep logs under ignored `bench-results/`.

## CTE regressions

Use this plain control and each variant separately. On both APIs the control runs fast. At `03bdfd0` the first hint disappears and the outer hint causes `FastOnlyTrap: scan:comment`.

```sql
WITH c AS (SELECT 1 UNION ALL SELECT 2) SELECT * FROM c;
WITH c AS (SELECT /*+ QB_NAME(seed) */ 1 UNION ALL SELECT 2) SELECT * FROM c;
WITH c AS (SELECT 1 UNION ALL SELECT 2) SELECT /*+ QB_NAME(main) */ * FROM c;
WITH c AS (SELECT /*+ QB_NAME(seed) */ 1 UNION ALL SELECT /*+ QB_NAME(step) */ 2)
SELECT /*+ QB_NAME(main) */ * FROM c;
```

Require `seed` on `with[0].stmt.ast`, `step` on its `_next` and `main` on the root, only where written. Assert no other owners. Repeat with recursive and multiple CTEs. Confirm invalid trailing SQL is still rejected. Test with the trap on for native routing, then normally for locations, serialization and reparse.

## Structured hints

```sql
SELECT /*+ JOIN_PREFIX(@qb a,b) INDEX(a idx_a,idx_b)
           SET_VAR(sort_buffer_size = 16M) MAX_EXECUTION_TIME(500) */
       DISTINCT a.id FROM a JOIN b ON b.id=a.id WHERE a.id=?;
```

Assert the ordered public values directly. This is a syntax test. Table and query block resolution are out of scope.

```ts
[
  { name: 'JOIN_PREFIX', queryBlock: 'qb', tables: [{ table: 'a' }, { table: 'b' }] },
  { name: 'INDEX', table: { table: 'a' }, indexes: ['idx_a', 'idx_b'] },
  { name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'number', value: 16, scale: 'M' } },
  { name: 'MAX_EXECUTION_TIME', value: 500 }
]
```

- Test each supported hint name, empty lists where legal, `JOIN_FIXED_ORDER()`, `JOIN_ORDER(a@q,b@r)`, `NO_INDEX(t@q i1,i2)`, strategies, backticks and escaped quotes. Include a quoted SET_VAR string with commas and parentheses, scaled values and numeric boundaries. Change a table, an index and a value, then verify sqlify and reparse reflect the edits without mutating the input.
- Check `SELECT/*+ QB_NAME(a) */ /*+ QB_NAME(b) */ 1` keeps only `a`. Check `EXPLAIN /*+ QB_NAME(x) */ SELECT /*+ QB_NAME(y) */ 1` keeps only `y` on the child. Include mixed case, newlines and tabs.
- `/*+ QB_NAME(a) BROKEN( QB_NAME(b) */` and `/*+ QB_NAME(a), QB_NAME(b) */` retain only `a`. A bad first hint leaves no field. Test unknown names, bare names, schema qualifiers, mixed block scopes, wrong separators, escaped delimiters, misplaced malformed comments and unterminated comments.
- Keep the existing five-verb, nested query, UNION, INSERT … SELECT, EXPLAIN, version comment, location, reuse and multi-statement cases. Prove hint text never contributes tables, columns, parameters or statements.
- Require strict TypeScript narrowing by hint name and negative compile tests for mismatched fields. Mutate real outputs to remove required fields or supply malformed tables, indexes, assignments and legacy raw arguments. Check both the AST and result guards. Verify single-table, multi-target and USING DELETEs with and without hints. Missing `table`, `table: 42` and invalid `addition` must fail.

## Record results

| Check | Starting evidence | Candidate |
| --- | --- | --- |
| Full build, npm pack and six installed entry points | Passed | Pending |
| Mocha and MySQL type suite | 1,762 passing, 1 pending and 1,664 passing | Pending |
| Positive corpus on each API | 3,748 passed with weakened DELETE guard | Pending |
| Rejected and edge inputs | 293 intended rejections per API, 10 edge cases | Pending |
| Stable SQL round trips | 0 failures on 3,748 inputs | Pending |
| Native routing and ownership | Leading pairs passed, CTE variants above failed | Pending |
| Paired timings by API and route | Measure against the starting build | Pending |

- [ ] All valid inputs parse. Zero statement or wrapper type failures on either API. No guard weakening or skipped fixtures.
- [ ] Structured hints and DELETE targets pass the positive and negative tests. Both CTE regressions pass in the shipped package.
- [ ] Zero new fallbacks, hint losses or hint-induced restarts on fast controls. No reproducible plain-query slowdown. Record incremental hint cost and measured improvements.
- [ ] Report **ready** or **blocked** based only on package evidence. For any failure give the fixture ID or SQL, API, route, field path and observed result. Leave merging to the maintainer.

## Progress log

Node v24.22.1. Starting build saved to `bench-results/baseline-build/` (mysql.js, src, from 03bdfd0 plus docs commits; no parser source changes since).

- [x] Step 1: `Delete.table` restored in `types/mysql.d.ts` (`(From & { addition?: boolean })[] | null`; null only for `DELETE FROM a, b USING ...`). Guards regenerated. Strict compile checks and `delete-table.spec.ts` (21 tests, mutations for missing, `42`, bad `addition`) pass.
- [x] Step 2: CTE fix in `src/mysql-fast/select.ts`: first branch parsed once (`parseUnionChainAt` takes the already-parsed first branch), and the end-of-input scan runs only at top level. `cte-optimizer-hints.spec.ts` (36 tests) passes on both APIs, with the trap on, round-trip and locations. Lint passes.
- [x] Step 3: structured hints. Shared reader `src/optimizer-hints.js` (inlined into `pegjs/mysql.pegjs` by an `@inline` directive in `scripts/grammar.js`, MySQL only), discriminated `OptimizerHint` union in `types/mysql.d.ts`, one formatter in `src/util.js`, specs and bench expectations converted. `structured-hints.spec.ts` 27 tests; full `test:types:mysql` 1748 pass; strict, lint, both builds pass. Server findings: `16m` accepted with a warning so kept as identifier; `MAX_EXECUTION_TIME(4294967296)` and overflowing scaled SET_VAR are dropped by MySQL, so the reader drops them; integers above MAX_SAFE_INTEGER use `{ type: 'large_number', value: string }`.
- [x] Step 4: native hint wiring. `selectAstWithHints` and `withHintsAfterType` removed; each AST is built once and `optimizer_hints` is attached only when present (select.ts, ast.ts, insert.ts, update.ts, delete.ts). Native routing and equality with the standalone Peggy build confirmed for all five verbs, nested SELECT, UNION, INSERT...SELECT, CTE body, DELETE subquery, EXPLAIN, bad suffix (valid prefix kept).
- [x] Step 5: `bench/hint-fixtures.mts` (2,458 pairs: 2,413 generated, 22 prehinted, 23 hand-written extras), `bench/hint-checks.mts`, rewritten `hint-placements.mts` and `hint-overhead.mts` (package-relative baseline default, no `/tmp`, stale-report check), `roundtrip.mjs` exits nonzero on failure, 10 placement regressions added to `fast-optimizer-hints.spec.ts`.
- [x] Step 6: final verification (logs in `bench-results/final/`), timings, and installed-tarball check.

## Final results (candidate = working tree on top of `e13cecd`, uncommitted; Node v24.22.1)

Candidate `build/mysql.js` sha256 is recorded in `bench-results/hint-overhead-routes.json`. Commands were run once each, in the runbook order, except that `npm run build` was replaced by `npm run lint`, `npm run typecheck:src` and `npx rollup -c`. `AGENTS.md` forbids `typegen.js` for MySQL work because it regenerates types from the PostgreSQL grammar.

| Check | Candidate |
| --- | --- |
| Lint, `typecheck:src`, `rollup -c`, `build:mysql:peggy` | Passed (typecheck first failed with 3 errors in `parseUnionChainAt`; fixed with a type guard) |
| Mocha | 1,762 passing, 1 pending, 0 failing |
| MySQL type suite (`test:types:mysql`) | 1,758 tests, 1,758 pass, 0 fail, 0 skipped |
| Positive corpus, `astify` and `parse().ast` | 3,748 of 3,748 each, 0 type failures, 0 crashes |
| Rejected and edge inputs | 293 intended rejections per API (unchanged), 10 edge inputs, 0 unexpected rejects |
| Stable SQL round trips | 3,748 statements, 0 failures |
| Placement and ownership (`hint-placements.mts`) | 2,458 pairs, 0 failures. astify: plain fast 2,170, hinted fast 2,171. parse: plain fast 2,165, hinted fast 2,166 |
| Routes (`hint-overhead.mts routes`) | 0 failures. AST-only restarts: baseline plain 185, candidate plain 185, candidate hinted 184, hint-induced 0. Recovered fallbacks: 287 (astify) and 292 (parse) checked, 0 failed |
| Paired timing, 5 alternating runs | See below |
| Pack and installed package | 109 files, no peggy, bench or test files. Installed into `bench-results/pkg-check/`: root and `build/mysql` via require (38/38) and import (38/38), both UMD builds in a `vm` with `window`/`self` (32/32), strict `tsc` narrowing by hint name with no casts. Hints, CTE owners, DELETE targets and sqlify pass. |

Timing (median per statement, candidate over baseline, spread across runs in brackets):

| API and route | Ratio | Notes |
| --- | --- | --- |
| astify, plain fast (2,170) | 0.993 [0.971, 1.018] | 12.7 us each; control noise 1.029 |
| parse, plain fast (2,165) | 0.998 [0.986, 1.013] | 16.5 us vs 16.6 us |
| astify, hinted fast | 0.901 [0.854, 0.920] | removed reconstruction and key copying |
| parse, hinted fast | 0.911 [0.878, 0.927] | |
| extras plain (short SELECTs, JOIN_PREFIX join, writes, CTEs) | 0.966 (astify), 0.971 (parse) | |
| extras hinted | 0.338 (astify), 0.368 (parse) | the CTE hints were on a Peggy fallback at the baseline |
| hint cost on the same candidate query, fast set | +6.7% (+856 ns) astify, +4.5% (+749 ns) parse | |
| hint cost, extras | +9.8% (+1,427 ns) astify, +8.2% (+1,420 ns) parse | |

No repeatable plain-query slowdown, so nothing needed isolating.

Known gaps and decisions:
- Server behaviour decided the edge cases: `16m` is accepted with a warning (kept as an identifier); `MAX_EXECUTION_TIME(4294967296)` and overflowing scaled `SET_VAR` values are dropped; integers above `Number.MAX_SAFE_INTEGER` use `{ type: 'large_number', value: string }`.
- 21 statements per API (`SELECT ... FROM DUAL`) get `isDual` added to `columns[0].expr` by `sqlify`. The baseline does the same, so they are recorded as `preexistingMutation`, not failures.
- GRANT and REVOKE get no generated hint pairs because their `SELECT` is a privilege word.
- A bad first hint, and a hint after the statement, go to Peggy by design. Results equal Peggy's.
- The package has no `mysql` subpath; MySQL is `node-sql-parser/build/mysql`. The root `types.d.ts` entry was not compiled, and `DELETE a, b USING ...` was not tested in the installed package.
- `src/optimizer-hints.d.ts` is not checked against the public union beyond the compile in `typecheck:src`.

## Verdict: **ready**

Every check above passed with zero failures on package evidence. All changes are uncommitted in the working tree for the maintainer; nothing was committed, merged or stashed.

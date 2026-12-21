# MySQL release checklist

**The corpus passes with zero type failures.** Validate the actual results of both APIs against the MySQL declarations. Stop there. Different AST values, formatting, list contents or error text from another parser or revision do not block a type-correct result.

Base `7a11e0a`. Complete the [work order](BENCH_TODO.md) using the [runbook](FAST_PARSER.md). Replace blanks with results and identify the exact candidate commit or build hashes. Keep large logs in ignored `bench-results/`.

## Starting evidence

| Check | At 7a11e0a | Candidate |
| --- | --- | --- |
| Full build and npm pack | Passed | Passed in a clean copy (`npm ci`, `npm run build` incl. all dialects, `build:mysql:peggy`, `npm pack`): 109 files, tarball shasum `bdcf2641b9763d524447fe556dfff671372c487b`. Uncommitted working tree on `5d40e2b`; release `build/mysql.js` sha256 `51c561ec…dd61e0`, `build/mysql.mjs` `70a84f5c…49d7813`, Peggy-only `bench-results/peggy-build/mysql.js` `49e46e27…c38c36393` |
| Mocha | 1,762 passing, one pending | 1,762 passing, one pending (same pre-existing pending test) |
| Strict MySQL type tests | Passed | Passed: strict tsc plus 1,664/1,664 node tests |
| Package SQL corpus | 3,692 positive cases on each API, zero statement or wrapper guard failures | 3,748 positive cases (56 new fixtures) on each API: 3,748 pass, 0 syntax rejections, 0 statement or wrapper guard failures, 0 crashes |
| Other available package-local SQL inputs | Report coverage by source | `test/types/mysql/rejected/*.sql` (12 files, 293 inputs): all 586 API calls are intended rejections, 0 accepted, 0 crashes. `bench/fixtures/edge-cases.json` (10 inputs): 14 guard passes, 2 intended syntax errors, 4 empty results (empty and whitespace-only input return `[]`; counted separately, not as type passes), 0 failures. See `bench/corpus-types.mts` |
| Local parse → sqlify → reparse | 36 failures, including 4 among the hint inputs | 0 failures over 3,748 statements (`bench/roundtrip.mjs`); sqlify no longer mutates its input AST |
| Generated hint placements | All 1,825 lost the hint | 1,854 cases now (fixtures grew; optimizer-hints.sql excluded): 0 lost the hint, 0 wrong owner, 0 metadata diffs, 0 round-trip losses |
| Fast routes on those inputs, plain → hinted | `astify` 1,644 → 0, `parse` 1,642 → 0 | Fast controls (fast on both builds): `astify` 1,657 → 1,657, `parse` 1,655 → 1,655. 0 hint-induced fallbacks, 0 newly declined plain inputs, 0 hint-induced restarts |

## Hint regressions

Use independent AST assertions for the ordered names, argument text and owner. Check serialization and reparse. Run against the release and fresh Peggy with and without locations. Also run the eight positive examples in the first SQL block on the production build with default options and `MYSQL_FAST_ONLY_TRAP=1`. Both APIs must return the expected hints without entering Peggy.

```sql
SELECT /*+ JOIN_PREFIX(a,b) MAX_EXECUTION_TIME(500) */ DISTINCT a.id FROM a JOIN b ON a.id=b.id;
EXPLAIN FORMAT=JSON SELECT /*+ QB_NAME(outer_q) */ * FROM (SELECT /*+ QB_NAME(inner_q) */ id FROM t) AS d;
WITH c AS (SELECT /*+ QB_NAME(cq) */ id FROM t) SELECT /*+ NO_MERGE(c) */ * FROM c;
SELECT /*+ QB_NAME(lhs) */ 1 UNION ALL SELECT /*+ QB_NAME(rhs) */ 2;
INSERT /*+ SET_VAR(sort_buffer_size=16384) */ INTO t SELECT /*+ QB_NAME(src) */ id FROM u;
REPLACE /*+ SET_VAR(sort_buffer_size=16384) */ INTO t VALUES (?);
UPDATE /*+ NO_RANGE_OPTIMIZATION(t PRIMARY) */ t SET a=? WHERE id=?;
DELETE /*+ MAX_EXECUTION_TIME(1000) */ FROM t WHERE id=?;
```

**Ignored placements.** Each statement below must parse through both APIs with no `optimizer_hints` field, no emitted hint and no hint on reparse. The malformed body in the last example must never reach the hint parser.

```sql
/*+ QB_NAME(x) */ SELECT 1;
EXPLAIN /*+ QB_NAME(x) */ SELECT 1;
SELECT DISTINCT /*+ QB_NAME(x) */ id FROM t;
SELECT id FROM /*+ QB_NAME(x) */ t;
SELECT /* ordinary */ /*+ QB_NAME(x) */ 1;
SELECT * FROM t FOR UPDATE /*+ QB_NAME(x) */;
INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE /*+ QB_NAME(x) */ id=2;
SELECT 1 /*+ broken( */;
```

- In `SELECT/*+ QB_NAME(a) */ /*+ QB_NAME(b) */ 1`, keep only `a` through serialization and reparse. Repeat with a newline and tabs between the verb and first comment. Test an intervening line comment closes the window. In `EXPLAIN /*+ QB_NAME(x) */ SELECT /*+ QB_NAME(y) */ 1`, keep only `y` on the SELECT.
- Add `JOIN_ORDER(@qb a,b)`, backtick identifiers, `SET_VAR` with quoted commas, spaces and parentheses, mixed case and adjacent keyword/comment boundaries. Test ignored or inapplicable hints independently of optimizer effects.
- Check ordinary `/* … */`, `/* + … */`, `/*! … */`, strings and identifiers containing hint-like text, bad delimiters and unterminated comments. Keep `USE INDEX`, `FORCE INDEX` and `IGNORE INDEX` independent.
- Generate the 1,825 cases by inserting ` /*+ QB_NAME(q_test) */` just after the leading keyword matching `/^\s*(select|update|insert|replace|delete)\b/i` in each original fixture. Keep duplicates. Require the hint on the expected node and after round trip. Assert hint order and scope directly. Test that hint text never introduces spurious metadata with focused examples. Verify [fast routing per input and API](FAST_PARSER.md#hint-overhead-check).

## Syntax cases

- Both parsers currently accept `SELECT COUNT(a,b) FROM t` and predicates `a > ALL ()`, `a LIKE ANY (SELECT 1)`, `a <=> ALL (SELECT 1)`. Verify rejection alongside valid COUNT DISTINCT lists, GROUP_CONCAT, ordinary comparisons and valid quantified subqueries.
- Recheck `ALTER TABLE t ENABLE KEYS, ANALYZE PARTITION p0` and `SELECT CASE WHEN a THEN b ELSE c END COLLATE = x FROM t`. Confirm failure is grammatical before tightening rules.
- Both currently reject `ALTER TABLE t ENGINE InnoDB, CHARSET=utf8mb4 COLLATE utf8mb4_bin` and `CREATE TABLE t (a INT) checksum=1`. Cover mixed-case CHECKSUM and DELAY_KEY_WRITE plus invalid values. Record SQL mode and distinguish syntax errors from engine or execution errors.

## Existing round-trip failures

Reproduce all 36 by ID with `astify(sql)`, `sqlify(ast)`, then `astify(output)` on each ordered fixture. Fix lost names, clauses, invalid emitted SQL and valid quoted forms rejected on reparse. Check intended MySQL behavior before changing acceptance. Add a regression per root cause.

- `alter.sql` #20, #21, #125, #265–266, #381–384. DROP CHECK or CONSTRAINT, column visibility and RENAME INDEX or KEY.
- `create.sql` #67–68, #446, #547. Index USING placement.
- `drop.sql` #10–13 and `show.sql` #44–46, #52–55. Quoted database names.
- `grant.sql` #16, #20, #24, #38, #43. Multiword privileges.
- `insert.sql` #59–61 and `select.sql` #1031. Row aliases and consecutive unary minus. Include their hinted forms.
- `load.sql` #12, `show-status.sql` #1 and `show.sql` #62. Missing character set or LOG keyword.

## Merge decision

- [x] The full build, published entry points and package tests work. Report any pre-existing skips. (One pre-existing mocha pending test, unchanged.)
- [x] Independent tests cover all five hintable verbs, nested scopes, EXPLAIN and the known parser bugs.
- [x] Ignored comments stay absent. On each API every fast control remains fast with hints. Record [routing and timing](FAST_PARSER.md#hint-overhead-check). Require zero hint-induced fallbacks or restarts and no reproducible unhinted slowdown. (See timing below; fast-path unhinted time unchanged within noise.)
- [x] Strict type checking passes. For each corpus source report inputs, successes, syntax rejections and type failures per API. Every expected-valid query parses. Every returned statement and parse wrapper passes its guard.
- [x] List any failing input ID, API, field path and observed shape. Mark **ready** or **blocked** on parser evidence alone. No historical corpus replay or downstream suite is required. **No failing inputs. Status: ready.**

## Release verification

Clean copy at `/tmp/nsp-release2/pkg` (rerun on the final tree after the follow-up fixes) (tracked + untracked non-ignored files, no `build/`, `umd/` or `bench-results/`), Node v24.22.1.

| Step | Result |
| --- | --- |
| `npm ci` | exit 0 |
| `npm run build` (lint, typecheck:src, typegen, all dialect bundles) | exit 0, 60 build files, 30 umd files |
| `npm run build:mysql:peggy` | exit 0, bundle check "no fast-parser modules or markers" |
| `npm run test:only` | 1,762 passing, 1 pending |
| `npm run test:types:mysql` | 1,664 / 1,664 |
| `npm pack` | exit 0, 109 files; top-level contents LICENSE, README.md, ast, build, package.json, types, types.d.ts, umd. No test, bench, scratch, src, pegjs or Peggy-only files |
| Installed tarball (`bench-results/install/smoke.mjs`) | `require` and `import` of `node-sql-parser` and `node-sql-parser/build/mysql`; `require` of `node-sql-parser/umd` and `/umd/mysql`; `NodeSQLParser` browser global in a clean `vm` context for both UMD files. Every resolved file is inside the installed package. All 77 declared export targets exist and every `./build/*` and `./umd*` export loads with a `Parser`. Plain SELECT, hinted SELECT and hinted UPDATE: parse shape, hint, sqlify keeps `/*+`, reparse keeps hints |
| Installed entry points vs public guards (`smoke-types.mts`) | 4 entry points × 4 statements (incl. hinted INSERT … SELECT with `;`): `isTableColumnAst` and `isAST` pass on both APIs |
| Corpus type check on the clean production MySQL build (`bench/corpus-types.mts`, same checks as the runbook heredoc) | 3,748 positive fixtures pass on both APIs; rejected/*.sql and edge cases as above |

Note: the first attempt to build the clean copy under `bench-results/` failed in lint because ESLint found `eslint-plugin-filenames` twice (copy and parent package `node_modules`). This is an environment artifact of nesting; the copy was moved to `/tmp` and built clean.

### Hint overhead (`bench/hint-overhead.mts`)

Baseline: production MySQL build saved before any hint edit (`bench-results/baseline-build/mysql.js`, built at `5d40e2b`, same source as 7a11e0a for `src/` and `pegjs/`). Candidate: the release build above (byte-identical to the clean-copy build). Same machine, Node v24.22.1, no flags.

Routing (`routes`, trap on, plain then hinted, per API, by fixture ID; fast control = plain fast on both builds): see the table at the top. Extras covered: short SELECT, point SELECT, the hinted JOIN_PREFIX join, adjacent `SELECT/*+`, `UPDATE/*+`, repeated comments after the hint, nested derived-table hint, UPDATE, DELETE, INSERT, REPLACE, INSERT … SELECT with the hint on the inner SELECT. Restarts, traced by calling `parseSelectAstOnly` directly from both sources outside timing: 1,351 SELECTs, 134 restart on 7a11e0a and on the candidate both plain and hinted (identical sets), 0 hint-induced restarts, 0 restarted queries lost their hint. AST-only SELECTs stay AST-only.

Timing (`timing`, trap off, fresh child process per build per run, five paired runs with alternating build order plus a base-vs-base noise run, all sets warmed then timed in interleaved rounds, in-memory inputs). Median ns per statement, candidate/base median of paired ratios [min–max], final tree:

| API | Set | n | Base | Candidate | Cand/Base | Base/Base noise |
| --- | --- | --- | --- | --- | --- | --- |
| astify | fast, unhinted | 1,645 | 10,385 | 9,813 | 0.942 [0.936–1.002] | 0.990 |
| astify | extras, unhinted | 12 | 9,736 | 9,241 | 0.949 [0.894–0.971] | 1.006 |
| astify | fallback, unhinted | 197 | 278,999 | 285,705 | 1.019 [0.967–1.030] | 0.998 |
| astify | fast, hinted | 1,645 | 235,099 (Peggy) | 11,335 | 0.048 | — |
| parse | fast, unhinted | 1,643 | 14,484 | 13,977 | 0.958 [0.803–0.970] | 0.998 |
| parse | extras, unhinted | 12 | 13,640 | 13,140 | 0.952 [0.804–0.973] | 1.021 |
| parse | fallback, unhinted | 199 | 278,149 | 284,315 | 1.018 [0.905–1.030] | 0.995 |
| parse | fast, hinted | 1,643 | 232,441 (Peggy) | 15,157 | 0.065 | — |

Incremental cost of reading hints on the candidate, hinted vs the same plain SQL (paired by run): astify fixtures 1.146× (+1.4 µs), extras 1.192× (+1.8 µs); parse fixtures 1.084× (+1.2 µs), extras 1.135× (+1.7 µs). This includes decoding the hint, the `optimizer_hints` array and the reordered select/write node.

- Fast path, unhinted: no slowdown (0.94–0.96×).
- Peggy fallback, unhinted: 1.02× of base on the final tree (noise 0.995–0.998). An earlier run measured 1.05–1.06×; isolating the hint slot then showed it costs about 1–2% on Peggy-parsed SQL. The fallback set also grew with the new version-comment fixtures. Not a reproducible slowdown on the fast path.

## Follow-up items (resolved)

- **Version comments.** `SELECT /*!80000 1 */` was rejected, and `SELECT 1 /*!80000 + 1 */` parsed as `SELECT 1` (MySQL returns 2). `pegjs/mysql.pegjs` now expands `/*! … */` and `/*!NNNNN … */` before parsing, modelling the 8.4.11 server: no version or version ≤ 80411 runs the contents, a larger version is skipped, 6 digits count only when followed by whitespace, fewer than 5 digits mean no version. Strings, backtick names, line comments and ordinary comments are honoured; output keeps the input's length and newlines, so offsets point into the original SQL; unterminated forms keep their syntax error. A version-comment delimiter closes the hint window after a verb, as in MySQL (checked with `SET_VAR(sort_buffer_size=…)`). The fast path is unchanged: it declines any SQL containing a comment, so these inputs go to Peggy. Tests: `version-comments.sql` (13 statements), `version-comments.spec.ts` (11 tests, both builds).
- **`EXPLAIN /*+ x */ SELECT …`.** Legal in MySQL 8.4 (the comment is ordinary). Parsed correctly with no hint. It goes to Peggy because the fast path sends any comment in that position to Peggy (`EXPLAIN /* c */ SELECT 1` too), not because of the hint. No change needed.
- **`a > ALL (SELECT 1)` duplicate fields.** The parser output was correct. `exprToSQL` in `src/expr.js` copied a subquery wrapper's `ast` fields onto the caller's AST, so `sqlify` mutated its input for every subquery (IN, EXISTS, ANY/ALL/SOME, derived tables, scalar subqueries). Present at 7a11e0a. Fixed by reading through a shallow copy. `sqlify-purity.spec.ts` (13 statements, both builds) checks the input is unchanged, sqlify is repeatable and the round trip is AST-identical. The quantified round-trip workaround in `syntax-cases.spec.ts` was removed.
- **Backtick qualifier shape.** Not a bug. `types/mysql.d.ts` declares `ColumnRefItem.table` and `db` as `string | QuotedName`; a quoted qualifier keeps its quoting. The difference appears only because sqlify adds backticks, so a bare `new.a` reparses quoted. The three INSERT row-alias regressions compare exact output plus a stable second sqlify and say so in a comment. Making both forms identical would change a public type; left to the maintainer.

## Remaining items

None.

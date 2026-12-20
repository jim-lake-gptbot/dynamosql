# MySQL parser results after 8522962

Use this page for the [next round](BENCH_TODO.md). Fill in the last column on the same ordered 3,692 inputs. The [runbook](FAST_PARSER.md) describes how to measure them. Baseline release SHA-256 begins `07514e616f1c`.

| Measure | Before | After |
| --- | ---: | ---: |
| astify fast / Peggy | 2,397 / 1,295 | — |
| parse fast / Peggy | 2,387 / 1,305 | — |
| Fast EXPLAIN fixtures on each API | 244 / 286 | — |
| Fast parameter examples on each API | 6 / 6 | — |
| Fixture differences vs freshly built Peggy on either API | 0 | — |
| Fixture AST or parse-result guard misses | 0 | — |

## Where time goes

These are fallback occurrences, including duplicates. The approximate warm timings are separate exploratory astify runs on each file's declined inputs. Remeasure locally. Reason counts indicate the first obstacle and may hide further ones.

| Fixture | astify / parse declines | Approx. ms | Starting points |
| --- | ---: | ---: | --- |
| select.sql | 239 / 249 | 59 | 38 locking reads, 19 quantified subqueries, 15 leading WITH clauses. See #109, #217, #95 and CAST #1045. |
| explain.sql | 42 / 42 | 10 | 7 locking reads and 4 quantified subqueries. Check #19, #26 and correlated #139. |
| create.sql | 392 / 392 | 66 | 250 CREATE TABLE cases. First declines include 83 table options (#82), 64 column options (#2), 27 type sizes (#234). |
| alter.sql | 234 / 234 | 35 | 131 ALTER action declines including 23 starting with ROW_FORMAT. Start at #28 for ENGINE. |

For each family record fast hits gained and lost by ID, remaining reasons and timing for both APIs. Keep the [parameter examples](test/types/mysql/param-markers.spec.ts) and literal equivalents as controls. Add explicit fast-hit tests for new supported forms.

## Expression cases

The previous exploratory sweep found 28 accepted statements that failed guards. Reproduce all 28 directly from these groups. Each group needs independent assertions for both builds.

- **20 cases.** Cross `EXTRACT(YEAR FROM ?)`, `EXTRACT(YEAR FROM d)`, `(@x := ?)` and `(@01 := ?)` with SELECT WHERE, UPDATE WHERE, DELETE WHERE, SELECT HAVING and SELECT ORDER BY. Test the emitted expression node, statement and parse wrapper. Add JOIN ON as a separate control.
- **2 cases.** Use `MATCH(a) AGAINST (?)` in HAVING and ORDER BY. Check direct expression narrowing too.
- **6 cases.** In `SELECT COUNT(…) FROM t`, try `t.*+1`, `a,t.*+1` and `IF(t.*,1,0)`, each with and without DISTINCT. Require syntax rejection. The IF forms currently serialize with a missing argument. Keep `COUNT(*)`, multiplication, a scalar subquery containing a wildcard projection and ``COUNT(DISTINCT a, t.`*`)`` working. Test ordinary argument count separately from DISTINCT lists.

Additional checks

- Replace a parsed join's `on` with `42`. Currently `isJoin` fails but `isFrom`, `isSelect` and `isAST` accept it through `BaseFrom`. Make the alternatives distinguishable even when a child is malformed. Preserve plain and derived tables.
- Change the left name in `SET @01 = 1` to the number `1`. Currently `isVar` fails but `isSetAssign` and `isAST` accept it. Correct the duplicated declaration and stale numeric-name comment. Test quoted names and system and bare SET prefixes.
- Check `SELECT @.1`, `SET @.1 = 2` and `SELECT @.x` against MySQL 8.4 syntax. Preserve source spelling for valid names. Distinguish a dotted name from arithmetic and from an ordinary decimal literal.

## Handoff

- [ ] Record build hashes, local commands and failures, route changes, timings by run order and noise.
- [ ] Record independent syntax decisions, tests for all three expression groups and mutations, and intentional AST or error changes.
- [ ] List remaining expensive SQL forms, deferred cases and any speed trial reverted. Keep raw reports under `bench-results/`.

## Progress log

### Step 0: control (release sha12 07514e616f1c)
- Control classification reproduced: astify 2,397 fast / 1,295 declined, parse 2,387 / 1,305, no non-trap exceptions. Raw: `bench-results/control/classify.json`, `bench-results/classify-routes.mjs`.
- Top decline reasons (both APIs): alter-action 131, not-select 126, reserved-word 94, table-ref 88, create-kind 87, column-option 83, table-option 83, function 69.

### Step 1a: locking reads (done)
- `src/mysql-fast/select.ts` (`parseLockingRead`), `ast.ts` (`locking_read: string | null`), `scanner.ts` (`MODE` after `LOCK IN SHARE`).
- Spec `test/types/mysql/fast-locking-reads.spec.ts`: fast hit, Peggy equality, independent lock fields. Fixture files left untouched to keep the 3,692-input population fixed.
- Fast hits vs control by ID: astify 2,431 (+34, 0 lost), parse 2,421 (+34, 0 lost). Whole-fixture equality vs fresh Peggy: 3,692 passed. typecheck, lint, test:types:mysql (1302), test:mysql:quick pass.
- Still declined to Peggy: locking in UNION branches, derived tables, INSERT...SELECT, `(SELECT ...) FOR UPDATE`, `OF` names with `$` or escaped backticks.
- Known quirk: `ORDER BY id LIMIT 5 FOR UPDATE` does not round-trip through sqlify (adds ASC); predates this change.
- Timing: not yet measured (done at the end for all changes).

### Step 1b: ANY / SOME / ALL subquery comparisons (done)
- `src/mysql-fast/expressions.ts` (`parseQuantified`, `isQuantifierWord`); no AST type change (existing `binary_expr`/`function` shapes). Spec `test/types/mysql/fast-quantified-subquery.spec.ts` (16 tests, fast and Peggy builds).
- Cumulative fast hits vs control by ID: astify 2,458 (+61, 0 lost), parse 2,448 (+61, 0 lost). 34 of the 61 come from locking reads, 27 from quantified subqueries. No quantified declines remain in the fixtures. Equality vs fresh Peggy: 3,692 passed; test:types:mysql 1318 pass.
- Still declined: `<=>` with ANY/ALL, nested subqueries inside a quantified subquery.
- Peggy accepts but MySQL 8.4 rejects (deferred, not fixed): `a > ALL ()`, `a LIKE ANY (SELECT 1)`, `a <=> ALL (SELECT x FROM t)`.
- Peggy sqlify of these loses the subquery `{ ast }` wrapper, so the spec compares fast sqlify text with Peggy's instead of asserting an exact round trip.

### Step 1c: index hints (done)
- `src/mysql-fast/select.ts`, `ast.ts`; spec `test/types/mysql/fast-index-hints.spec.ts` (17 tests, fast and Peggy). No type change (`IndexHint` already in `types/mysql.d.ts`).
- Cumulative fast hits vs control by ID: astify 2,487 (+90, 0 lost), parse 2,477 (+90, 0 lost); this step alone +29. Equality vs fresh Peggy: 3,692; test:types:mysql 1335 pass; peggy-vs-release 0 differences.
- Still declined: index hints in UPDATE/DELETE table refs, quoted index names (scanner), any input with `/* */` comments (scanner declines comments).
- Peggy's own sqlify round trip differs from the original AST for `ON t1.a = t2.a` (column backticking), so the spec compares hint fields and sqlify stability.
- Remaining select/explain declines ranked (raw: `bench-results/rank-select.out.json`): INTERVAL 14 (3.5 ms), WITH 12 (2.9), MATCH...AGAINST 12 (2.6), like-operand 9 (2.5), COLLATE postfix 6, paren-union 5, WINDOW 6, CAST CHAR 6, WITH RECURSIVE 3, PARTITION 4.

### Step 2: CREATE TABLE / ALTER TABLE options (partly done)
- Shared value reader for ROW_FORMAT, ENGINE, CHARSET/CHARACTER SET, COLLATE in `create-table.ts` and `alter.ts`; type sizes and ZEROFILL column option added. Specs `fast-create-alter-options.spec.ts` (13) and `fast-create-column-options.spec.ts` (6), run on fast and Peggy builds. All statements checked on MySQL 8.4.
- Cumulative fast hits vs control by ID: astify and parse +199, 0 lost. This step: create.sql +54, alter.sql +55 (per file vs `bench-results/candidate/classify.before-ddl.json`), 0 lost. test:types:mysql 1354 pass; equality vs fresh Peggy 3,692; peggy-vs-release 0 differences.
- Deferred: column options REFERENCES (24 inputs), GENERATED / AS (15), remaining alter-action (79) and table-option (50) declines, create-kind (87).
- Peggy/MySQL disagreement: `ALTER TABLE t ENGINE InnoDB, CHARSET=utf8mb4 COLLATE utf8mb4_bin` is accepted by MySQL, rejected by Peggy; fast path declines it too. `DOUBLE(10) ZEROFILL` rejected by Peggy.

### Step 3: EXPLAIN of complete queries and writes (done)
- `pegjs/mysql.pegjs` (`explain_child`, four `explain_stmt` alternatives), `src/explain.js` (serializes through `unionToSQL`), `src/mysql-fast.ts` (`tryExplain` routes UPDATE/DELETE/INSERT/REPLACE to fast readers). No type change (`Explain.expr` already covers Select with `_next`, Update, Delete, Insert_Replace). Spec `fast-explain-complete.spec.ts`: 21 tests on fast and Peggy builds. test:types:mysql 1375 pass; equality 3,692; peggy-vs-release 0 differences.
- Fast: EXPLAIN UPDATE/DELETE/INSERT/REPLACE, plain and FORMAT=JSON/TREE/TRADITIONAL. Declined once to Peggy (`explain-union`): EXPLAIN of UNION / UNION ALL / parenthesized set-op chains (Peggy parses and serializes them). `EXPLAIN t col` still returns `type: 'desc'`.
- No fixture route changes from this step (fixtures contain no EXPLAIN writes or EXPLAIN UNION); cumulative vs control stays +199 / 0 lost on each API.
- Intentional changes: `Explain.expr` can now hold UPDATE/DELETE/INSERT/REPLACE/set-op nodes; before, `EXPLAIN INSERT ... SET` was sqlified as `EXPLAIN SELECT`. `explainToSQL` keeps UNION tails.
- Rejected by MySQL 8.4 and both builds: `EXPLAIN UPDATE t SET`, `EXPLAIN INSERT INTO t`, `EXPLAIN DELETE FROM`, `EXPLAIN REPLACE INTO t`, UNION with no right operand, `FORMAT=` empty, `FORMAT=XML`.
- Known, not fixed: the shared union serializer appends `ASC` to `ORDER BY` in UNION tails (also for plain SELECT UNION, both builds), so the spec uses Peggy-equivalence for those. Parameter markers `?` are accepted in EXPLAIN INSERT (MySQL accepts them only inside PREPARE); consistent with the rest of the parser.

### Step 4a: expression guard cases and AST guard mutations (done)
- Groups A (20) and B (2): `types/mysql.d.ts` lacked extract, assign, fulltext and parameter-marker members in `ExpressionValue`, `OrderBy` and predicate types; added `ParamMarker` and `Assign.parentheses?: true`. Spec `test/types/mysql/expression-guards.spec.ts` (16 tests, both builds).
- Group C (6): `column_ref` in `pegjs/mysql.pegjs` accepted `tbl.*` in any expression position; removed the wildcard alternative and the top-level-only COUNT check. `COUNT(t.*+1)`, `COUNT(a,t.*+1)`, `COUNT(IF(t.*,1,0))` and DISTINCT forms are rejected on both builds. Kept: `COUNT(*)`, multiplication, scalar subquery with a wildcard projection (`SELECT (SELECT t.* FROM t) FROM u`, MySQL rejects only at name resolution with 1241 for a multi-column table), ``COUNT(DISTINCT a, t.`*`)`` (fast path declines it to Peggy). Spec `count-wildcard.spec.ts` (15 tests, both builds).
- Join mutation: `BaseFrom.join?: never`, `Join extends Omit<BaseFrom, 'join'>`. With `on` replaced by 42, isJoin, isFrom, isSelect and isAST all reject; plain and derived tables still pass. Spec `ast-guard-mutations.spec.ts` (27 tests, both builds).
- `SetAssign.left.name` is `string` (no number), stale comment corrected; there was no duplicated declaration to remove. `SET @01 = 1` stays valid with name `01` kept as source text; number names rejected by isSetAssign and isAST. `@@global.x`, `@@session.x` and bare `SET x` parse but MySQL rejects them at runtime (1193), so they are parse-only tests.
- Internal AST types: added `OriginNode`, `StarNode`, `ColumnRefNode.quoted_star` in `src/mysql-fast/ast.ts`; removed the matching `as unknown as` casts in insert, functions, select, expressions, misc. Left the `aggr_func` cast (no aggregate node in `Expr`).
- Checks after this step: test:types:mysql 1433 pass; equality 3,692; peggy-vs-release 0 differences; fast hits vs control +199 / 0 lost on each API.
- Pre-existing, not fixed: `COUNT(a,b)` accepted by both builds (MySQL rejects with 1064; outside the six cases); ORDER BY items gain ` ASC` through sqlify; backtick table in ``COUNT(DISTINCT a, t.`*`)`` reparses as a backtick node on both builds.

### Step 4b: leading-dot variable names (done)
- MySQL 8.4 accepts `SELECT @.1`, `SET @.1 = 2`, `SELECT @.x`, `@.1.2`, `@.1e3`, `@a.1`, `@x.1`, `@x+.5` (variable name text is kept as written, e.g. `.1`). It rejects ``@`a`.b``, `@a . 1`, `@@.1`, `@@a..b`, `SET a. = 1`, `SET a..b = 1`, `SELECT @.`. `SET @@a.1`, `SELECT @@1.5` and `SET a.1` parse but fail at runtime.
- Fixed in both `pegjs/mysql.pegjs` (`without_prefix_var_decl`) and `src/mysql-fast/scanner.ts` (`scanVariable`); ASTs deep-equal. `@@` and bare names still reject empty members. No type change. Spec `leading-dot-variables.spec.ts` (16 tests, both builds).
- Checks: test:types:mysql 1449 pass; equality 3,692; peggy-vs-release 0 differences; fast hits vs control +199 / 0 lost on each API.

## Final results (candidate build sha12 3cab3e8878ac; control 07514e616f1c)

| Measure | Before | After |
| --- | ---: | ---: |
| astify fast / Peggy | 2,397 / 1,295 | 2,596 / 1,096 |
| parse fast / Peggy | 2,387 / 1,305 | 2,586 / 1,106 |
| Fixture differences vs freshly built Peggy (peggy-vs-release, whole-fixture equality) | 0 | 0 (3,692 inputs) |
| Fixture AST or parse-result guard misses | 0 | 0 |
| Fast hits lost by ID, either API | n/a | 0 |

Fast EXPLAIN fixture and parameter-example counts were not re-measured separately; the fixtures contain no new EXPLAIN routes beyond the locking-read and quantified-subquery gains (see step 3). Fast hits gained by ID: locking reads +34, quantified subqueries +27, index hints +29, CREATE/ALTER options +83 (create.sql +54, alter.sql +55 includes type sizes and ZEROFILL), total +199 on each API (the per-step figures above are partly overlapping bookkeeping; the 199 total vs control is the authoritative count).

### Final package checks (run by me on the final tree)
build:mysql, build:mysql:peggy, typecheck:src, lint, test:mysql:quick all exit 0. test:types:mysql: 1449 tests, 1449 pass, 0 fail. `any`/`unknown` grep in `types/mysql.d.ts`: no matches. peggy-vs-release `--only fixtures,edge`: no differences. No existing `.sql` fixture or `bench/fixture-manifest.json` was modified (population fixed at 3,692).

### Timing (candidate/control median ms/pass ratios; below 1 is faster; 3 pairs per order; raw JSON in `bench-results/speed/final-*.json`, harness `bench-results/speed.mjs`, `speed-pairs.mjs`)
| API | Input set | Control-first | Candidate-first | Identical-build noise | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| astify | all 3,692 | 0.920 | 0.916 | 1.009 | improved ~8% |
| astify | fast-control 2,397 | 0.993 | 1.028 | 0.983 | inconclusive (earlier 6-pair run 1.025 both orders) |
| astify | select / explain / create / alter | 0.762 / 0.880 / 0.863 / 0.806 | 0.773 / 0.859 / 0.877 / 0.812 | ~1.0 | improved 13-23% |
| parse | all 3,692 | 0.886 | 0.887 | 0.997 | improved ~11% |
| parse | fast-control 2,387 | 1.021 | 1.013 | 1.000 | possibly 1-2% slower, near noise |
| parse | select / explain / create / alter | 0.857 / 0.872 / 0.874 / 0.816 | 0.826 / 0.867 / 0.831 / 0.813 | 0.97-1.04 | improved 13-18% |
Newly supported inputs (199 ids) run about 24x faster than the control's Peggy fallback (astify 39.9 to 1.65 ms/pass); counted separately from the speedups above.

### Reverted speed trials (all neutral, no repeatable gain)
`quoted_star` set only for quoted-name columns (parse 0.97-1.00, astify 0.97-1.03); `parseLockingRead` early exit; index-hint guard; quantifier check in `comparisonFrom`; removing the scanner MODE exemption. DDL option reader as a slowdown source was not tested.

## Remaining and deferred
- Residual possible 1-3% slowdown on previously fast inputs (astify unstable across runs, parse 1-2%); cause not found.
- Remaining expensive select/explain declines (224 inputs, ~27 ms): INTERVAL 14, WITH non-recursive 12, MATCH...AGAINST 12, like-operand 9, postfix COLLATE 6, paren-union 5, WINDOW 6, CAST CHAR 6, WITH RECURSIVE 3, locking in unions/derived tables 3, PARTITION 4. CREATE/ALTER: column options REFERENCES 24, GENERATED/AS 15, remaining alter-action ~79, table-option ~50, create-kind 87.
- EXPLAIN of UNION chains parses via Peggy only (declined once with `explain-union`), not on the fast path.
- Index hints in UPDATE/DELETE, quoted index names and comment tokens still decline in the fast scanner.
- Peggy accepts but MySQL 8.4 rejects: `a > ALL ()`, `a LIKE ANY (SELECT 1)`, `a <=> ALL (...)`, `COUNT(a,b)`. MySQL accepts but Peggy rejects: `ALTER TABLE t ENGINE InnoDB, CHARSET=utf8mb4 COLLATE utf8mb4_bin`.
- sqlify adds ASC to ORDER BY items (UNION tails and elsewhere), both builds; pre-existing.
- Raw reports: `bench-results/` (control, candidate, speed, prof). Nothing committed.

## Handoff
- [x] Build hashes, commands and failures, route changes, timings by run order and noise recorded above.
- [x] Syntax decisions, tests for the three expression groups and mutations, intentional AST or error changes recorded in steps 1-4.
- [x] Remaining expensive forms, deferred cases and reverted trials listed above.

## Round 2: remaining SELECT families (after the first final-results table above; supersedes its counts)
Fast hits vs control by ID, astify / parse, all 0 lost; whole-fixture equality 3,692 passed after each round (I ran the FAST_PARSER.md heredoc myself after rounds 5 and 6).
- INTERVAL expressions, MATCH...AGAINST, `CASE ... COLLATE`, CAST charset: +29 (`fast-select-expressions.spec.ts`, 23 tests). `CASE ... END COLLATE = x` still declines (Peggy accepts, MySQL rejects).
- Simple non-recursive CTEs: +13 (`fast-select-clauses.spec.ts`; `With.name` is now `{type:'default', value}` and `recursive?: true` in `types/mysql.d.ts`).
- WINDOW clause, `(SELECT ...) FOR UPDATE [NOWAIT|SKIP LOCKED]` (outer `_locking_read`, no `locking_read`): `fast-select-clauses-2.spec.ts`.
- LIKE with non-literal operands and ESCAPE (column, unary, var, function, cast, case): astify +29 / parse +37 cumulative with the items above. `(c)`/subquery operands, `MAX(c)`, multi-character ESCAPE and ESCAPE+COLLATE still decline. `difftest/peggy-recover.mts` corpus entry for `a LIKE b ESCAPE '!'` moved from declined to accepted.
- CAST/CONVERT targets and SELECT options (SQL_NO_CACHE, SQL_CALC_FOUND_ROWS, HIGH_PRIORITY, STRAIGHT_JOIN, ...): astify +41 (`fast-select-clauses-3.spec.ts`, 8 tests).
- Introducer strings (`N'x'`, `_binary'x'`, `_utf8mb4'x'`, ...), COLLATE after a function or FROM-subquery: +13 (`fast-select-clauses-4.spec.ts`, 9 tests). `_binary'x' COLLATE` declines (MySQL 1253).
- PARTITION in table refs, INTERVAL chains, join-operators forms: +22 (`fast-select-clauses-5.spec.ts`); INTERVAL chains that MySQL rejects (`INTERVAL 1 DAY - INTERVAL 1 DAY + NOW()`) now decline.
- INTERSECT/EXCEPT, SELECT INTO OUTFILE/DUMPFILE, EXPLAIN WITH, WITH RECURSIVE with UNION body: +17 (`fast-select-clauses-6.spec.ts`, 9 tests; the old assertion that `WITH RECURSIVE` declines was changed to fast == Peggy).
- Totals now: astify fast 2,747, parse fast 2,745 (control 2,397 / 2,387). test:types:mysql 1,516 pass; peggy-vs-release 0 differences; fixture-routes 0 mismatches.
- Still declined in select/explain: LATERAL derived with column list (select.sql#941), `(SELECT..) UNION (SELECT..) FOR UPDATE` (#1111), `star-with-items` (#704), plus smaller singles; remeasure with `bench-results/classify-routes.mjs` for the current list.
- Process note: the first final-results table above predates this round; timings in it are for build 3cab3e8878ac and must be rerun on the final build (see final timing section when written).

## Round 3: CREATE TABLE / ALTER TABLE remainder (astify 2,860 fast / parse 2,858; control 2,397 / 2,387; 0 lost)
- Inline `REFERENCES` column option (`parseReferenceDefinition`: table, columns, MATCH, ON DELETE/UPDATE): +24 ids. `REFERENCES tbl` without a column list, and any column option after the clause, still decline. Spec `fast-create-alter-options-2.spec.ts` (10 tests, both builds).
- Table options AVG_ROW_LENGTH, KEY_BLOCK_SIZE, MAX_ROWS, MIN_ROWS, STATS_SAMPLE_PAGES, CHECKSUM, DELAY_KEY_WRITE, COMPRESSION, CONNECTION, SECONDARY_ENGINE_ATTRIBUTE: +30. Alter actions: +51. Column options: +8. Total round 3b: +89 ids, all equal to Peggy. Spec `fast-create-alter-options-3.spec.ts` (20 tests, both builds).
- Declined on purpose: DATA/INDEX DIRECTORY (MySQL 8.4 rejects these forms), ENGINE_ATTRIBUTE (MySQL fails on InnoDB, 3981), lowercase/mixed-case CHECKSUM and DELAY_KEY_WRITE (Peggy rejects, MySQL accepts), quoted COMPRESSION values outside ZLIB/LZ4/NONE, `AVG_ROW_LENGTH = 01`.
- Still declined: `BLOB(n)` type size (18; Peggy maps the length to a size type with threshold rules), `ANALYZE PARTITION ALL` (Peggy emits a `*` column), CONVERT TO CHARSET, COALESCE/EXCHANGE/REORGANIZE PARTITION, GENERATED/AS column forms not yet matched, create-kind 87, reserved-word 85, show-form 61, not-select 110, trailing-token 36, column-option 36, alter-action 28, drop-kind 26.
- `ENABLE KEYS, ANALYZE PARTITION p0` is accepted by both builds but rejected by MySQL (Peggy gap, not changed).
- Checks: test:types:mysql 1,546 pass; equality 3,692; peggy-vs-release 0 differences; fixture-routes 0 mismatches.

## FINAL STATE (supersedes the earlier "Final results" table; candidate build sha12 eebdc6e18a47, control 07514e616f1c)

| Measure | Before | After |
| --- | ---: | ---: |
| astify fast / Peggy | 2,397 / 1,295 | 2,860 / 832 |
| parse fast / Peggy | 2,387 / 1,305 | 2,858 / 834 |
| Fixture differences vs freshly built Peggy on either API | 0 | 0 (3,692 inputs, FAST_PARSER.md heredoc run by me) |
| Fixture AST or parse-result guard misses | 0 | 0 |
| Fast hits lost by ID, either API | n/a | 0 |

Checks run by me on the final tree: build:mysql, build:mysql:peggy, typecheck:src, lint, test:mysql:quick exit 0; test:types:mysql 1,546 tests, 1,546 pass, 0 fail, 0 `parse failed`; peggy-vs-release `--only fixtures,edge` no differences; fixture-routes 3,692 calls, 0 outcome mismatches; `any`/`unknown` grep on `types/mysql.d.ts` empty; no `.sql` fixture or `bench/fixture-manifest.json` modified; scratch DB `zz_parser_chk` dropped. Every new fast spec was also run on the Peggy build by the agent (261 passing tests, 0 failing files). The full mocha suite (`npm run test:only`) was not run.

### Timing on the final build (candidate/control median ms/pass; below 1 is faster; raw JSON `bench-results/speed/final2-*.json`)
| API | Input set | Control-first | Candidate-first | Identical-build noise | Verdict |
| --- | --- | ---: | ---: | ---: | --- |
| astify | all 3,692 | 0.727 | 0.704 | 0.96-1.02 | improved ~27% (includes newly fast inputs) |
| astify | fast-control 2,397 (existing fast inputs) | 1.078 | 1.078 | 0.99-1.02 | repeatably slower, ~5-8% |
| astify | gained 463 ids | 0.050 | 0.049 | 1.00-1.07 | newly supported, ~20x faster than control's Peggy fallback; counted separately |
| parse | all 3,692 | 0.732 | 0.723 | 1.00-1.03 | improved ~27% |
| parse | fast-control 2,387 | 1.054 | 1.048 | 0.98-1.09 | repeatably slower, ~3-6% |
| parse | gained 471 ids | 0.063 | 0.065 | 0.95-0.99 | newly supported |
Groups (astify, candidate/control): select.sql 0.44, explain.sql 0.70, create.sql 0.73, alter.sql 0.61 (parse: 0.50, 0.72, 0.74, 0.61). The group figures include newly fast inputs.

### OPEN: slowdown on inputs that were already fast
FAST_PARSER.md requires no repeatable slowdown on existing fast inputs. This is NOT met: the existing-fast set is 3-8% slower in both run orders on both APIs. Cause not found despite: a CPU profile diff (spread across `peg$parse`, `current`, `tokenAt`, `parseSelectStatement`, GC; no single function), a per-file HEAD swap bisect (only `expressions.ts` trended below 0.97 and no hunk inside it was repeatable; `create-table.ts`, `functions.ts`, `constants.ts` could not be swapped because other files use their new exports), and reverted micro-trials (locking-read early exit, index-hint guard, quantifier check, scanner MODE exemption, `quoted_star` only for quoted names, introducer first-char guard, `peekAt(1)` reuse). Bundles and variants are in `bench-results/bisect/`, `bench-results/slow-baseline.mjs`. The speedup on all inputs comes from routing 463-471 more inputs to the fast path (about 100 ms to 5 ms per pass on those). Next step for whoever picks this up: bisect `functions.ts` and `create-table.ts` as a compiling set, and test whether the larger bundle or a megamorphic call site (e.g. `parseExpr` result shapes) is the cause.

### Remaining and deferred
- Declines left (astify): not-select 110, create-kind 87, reserved-word 85, show-form 61, trailing-token 36, column-option 36, alter-action 28, drop-kind 26, plus smaller families; `BLOB(n)` type size 18; INTERSECT/EXCEPT now fast; LATERAL with column list (select.sql#941), `(SELECT ..) UNION (SELECT ..) FOR UPDATE` (#1111), `star-with-items` (#704) still on Peggy. EXPLAIN of UNION chains parses via Peggy only (`explain-union`).
- Index hints in UPDATE/DELETE, quoted index names, and `/* */` comment tokens still decline in the fast scanner.
- Peggy accepts, MySQL 8.4 rejects (unchanged): `a > ALL ()`, `a LIKE ANY (SELECT 1)`, `a <=> ALL (...)`, `COUNT(a,b)`, `ENABLE KEYS, ANALYZE PARTITION p0`, `CASE ... END COLLATE = x`. MySQL accepts, Peggy rejects: `ALTER TABLE t ENGINE InnoDB, CHARSET=utf8mb4 COLLATE utf8mb4_bin`, lowercase `checksum` / `delay_key_write` table options.
- sqlify appends `ASC` to ORDER BY items (UNION tails and elsewhere) on both builds; pre-existing.
- Raw reports and helper scripts: `bench-results/` (ignored by git). Nothing committed.

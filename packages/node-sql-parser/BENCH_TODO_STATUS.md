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

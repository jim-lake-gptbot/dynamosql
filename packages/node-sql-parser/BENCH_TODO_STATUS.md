# MySQL release checklist

**The corpus passes with zero type failures.** Validate the actual results of both APIs against the MySQL declarations. Stop there. Different AST values, formatting, list contents or error text from another parser or revision do not block a type-correct result.

Base `7a11e0a`. Complete the [work order](BENCH_TODO.md) using the [runbook](FAST_PARSER.md). Replace blanks with results and identify the exact candidate commit or build hashes. Keep large logs in ignored `bench-results/`.

## Starting evidence

| Check | At 7a11e0a | Candidate |
| --- | --- | --- |
| Full build and npm pack | Passed | — |
| Mocha | 1,762 passing, one pending | — |
| Strict MySQL type tests | Passed | — |
| Package SQL corpus | 3,692 positive cases on each API, zero statement or wrapper guard failures | — |
| Other available package-local SQL inputs | Report coverage by source | — |
| Local parse → sqlify → reparse | 36 failures, including 4 among the hint inputs | — |
| Generated hint placements | All 1,825 lost the hint | — |
| Fast routes on those inputs, plain → hinted | `astify` 1,644 → 0, `parse` 1,642 → 0 | — |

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

- [ ] The full build, published entry points and package tests work. Report any pre-existing skips.
- [ ] Independent tests cover all five hintable verbs, nested scopes, EXPLAIN and the known parser bugs.
- [ ] Ignored comments stay absent. On each API every fast control remains fast with hints. Record [routing and timing](FAST_PARSER.md#hint-overhead-check). Require zero hint-induced fallbacks or restarts and no reproducible unhinted slowdown.
- [ ] Strict type checking passes. For each corpus source report inputs, successes, syntax rejections and type failures per API. Every expected-valid query parses. Every returned statement and parse wrapper passes its guard.
- [ ] List any failing input ID, API, field path and observed shape. Mark **ready** or **blocked** on parser evidence alone. No historical corpus replay or downstream suite is required.

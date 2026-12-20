# MySQL release checklist

Base `7a11e0a`. Complete the [work order](BENCH_TODO.md) using the [runbook](FAST_PARSER.md). Replace blanks with results and identify the exact candidate commit or build hashes. Keep large logs in ignored `bench-results/`.

## Starting evidence

| Check | At 7a11e0a | Candidate |
| --- | --- | --- |
| Full build and npm pack | Passed | — |
| Mocha | 1,762 passing, one pending | — |
| Local fixtures | 3,692 matched fresh Peggy on both APIs across six packaged entry points | — |
| Edge cases | 10 matched on astify | — |
| Local parse → sqlify → reparse | 36 failures, including 4 among the hint inputs | — |
| Generated hint placements | All 1,825 lost the hint | — |
| Frozen workload | 25,610 calls, 23,198 distinct SQL strings, replay unverified | — |
| Workload variants | 115,990 expected, replay unverified | — |

## Hint regressions

Use independent AST assertions for the ordered names, argument text and owner. Check serialization and reparse. Run against the release and fresh Peggy with and without locations.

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

- Add `JOIN_ORDER(@qb a,b)`, backtick identifiers, `SET_VAR` with quoted commas, spaces and parentheses, mixed case and adjacent keyword/comment boundaries. Test ignored or inapplicable hints independently of optimizer effects.
- Check ordinary `/* … */`, `/* + … */`, `/*! … */`, strings and identifiers containing hint-like text, multiple hint comments, bad delimiters and comments after a modifier. Keep `USE INDEX`, `FORCE INDEX` and `IGNORE INDEX` independent.
- Generate the 1,825 cases by inserting ` /*+ QB_NAME(q_test) */` just after the leading keyword matching `/^\s*(select|update|insert|replace|delete)\b/i` in each original fixture. Keep duplicates. Require the hint on the expected node and after round trip. With locations off, remove just the newly added hint from a copy and compare the rest to the unhinted result, including both lists. Investigate any exceptions by fixture ID.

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

- [ ] All five statement verbs, nesting and EXPLAIN have independent hint tests. No unexplained hint loss, moved scopes or altered unhinted results.
- [ ] All reproducible syntax and corpus differences have a reviewed disposition and regression tests. Report accepted and rejected totals, unexpected exceptions, metadata changes and remaining mismatches.
- [ ] Clean full build, packed exports, package tests, complete workload and variant checks pass. Record any pre-existing skips. Missing inputs or unverified steps stay open.
- [ ] State **ready** or **blocked** with specific evidence. Keep type follow-ups and performance work separate.

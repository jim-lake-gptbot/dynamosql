# MySQL parser targets after 2b0787c

Use the [work order](BENCH_TODO.md) and [measurement instructions](FAST_PARSER.md). Fill in the last column using the same inputs before and after. Report any remaining declines by SQL and reason.

| Package-local measure | Before | After |
| --- | ---: | ---: |
| Parameter examples handled fast by both APIs | 0/6 | — |
| Literal twins handled fast by both APIs | 6/6 | — |
| Plain EXPLAIN fixtures handled fast by both APIs | 0/286 | — |
| Original fixtures routed to Peggy | 1,549/3,692 | — |
| Original fixtures with guard failures | 0/3,692 | — |
| Valid predicate probes with guard failures | 20/80 | — |

## Parameter markers

Each of these falls back. Replacing every marker with `1` gives three AST-only and three full fast parses. Use those literal twins as regression controls.

```sql
SELECT ?
SELECT * FROM t WHERE id = ?
INSERT INTO t (a) VALUES (?)
UPDATE t SET a = ? WHERE b = ?
DELETE FROM t WHERE id = ?
SELECT * FROM t LIMIT ?
```

## EXPLAIN

All 286 statements in [explain.sql](test/types/mysql/explain.sql) go to Peggy. Removing just the first `EXPLAIN ` for diagnosis gives 243 fast SELECTs via `astify` and 242 via `parse`. Only the correlated subquery at `explain.sql#139` differs in routing. Every standalone child matched the original Peggy `ast.expr`, table list and column list. Freeze each API’s fast IDs before changing marker handling. Test the original statements unchanged.

One exploratory Node 24.24 run measured a median 46.9 ms for these 286 statements alone and 266.9 ms for all 3,692 fixtures. These separate warm runs identify a target. Remeasure both builds together before claiming a gain.

## Expression regressions

- Accept and round-trip ``COUNT(`*`)`` and ``COUNT(t.`*`)`` in a SELECT from t. Both currently fail. Reject `COUNT(t.*)`, `COUNT(DISTINCT t.*, a)` and `COUNT(DISTINCT a, t.*)`. The last currently parses, fails its guard and loses an argument on serialization.
- `SELECT @1, @01` currently produces the numeric name `1` twice. Preserve both spellings, including on assignment.
- Append each expression below to each prefix. Both builds accepted all 80. The first ten fail the statement guard for UPDATE and DELETE only.

```text
SELECT * FROM t WHERE
SELECT * FROM t JOIN u ON
UPDATE t SET b = 2 WHERE
DELETE FROM t WHERE
```

```sql
1
FALSE
NULL
@x
?
CASE WHEN a THEN 1 ELSE 0 END
'hi'
1.5
TRUE
0
a
a = 2
a IS NULL
a > 2 AND b < 4
NOT a
a BETWEEN 2 AND 4
a IN (2,3)
a LIKE 'foo'
ABS(a)
a + 1
```

## Handoff

- [ ] Record control and candidate build hashes, per-group medians, variability, both run orders, fast hits and remaining declines for both APIs.
- [ ] Record independent acceptance, rejection, AST, metadata, guard and SQL round-trip checks. List any intentional behavior changes and unresolved cases.
- [ ] Report package tests run, failures and any timing experiment reverted. Keep large logs in `bench-results/`.

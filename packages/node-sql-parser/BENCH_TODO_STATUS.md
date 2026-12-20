# MySQL parser targets after 2b0787c

Use the [work order](BENCH_TODO.md) and [measurement instructions](FAST_PARSER.md). Fill in the last column using the same inputs before and after. Report any remaining declines by SQL and reason.

| Package-local measure | Before | After |
| --- | ---: | ---: |
| Parameter examples handled fast by both APIs | 0/6 | 6/6 |
| Literal twins handled fast by both APIs | 6/6 | 6/6 |
| Plain EXPLAIN fixtures handled fast by both APIs | 0/286 | 244/286 (both APIs) |
| Original fixtures routed to Peggy | 1,549/3,692 | 1,295/3,692 |
| Original fixtures with guard failures | 0/3,692 | 0/3,692 |
| Valid predicate probes with guard failures | 20/80 | 0/80 |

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

## Results (candidate build 07514e616f1c vs control 6f69930b98d1)

All three parts are implemented; details of the work are in the new specs `param-markers`, `explain-format`, `explain-fast`, `count-quoted-star`, `user-var-numeric` and `predicate-guards` under `test/types/mysql/`.

### Fast hits
- Markers: 6/6 fast on `astify` and `parse` (checked with `MYSQL_FAST_ONLY_TRAP=1` in a separate process). Literal twins stay fast.
- EXPLAIN (explain.sql, 286 statements): 244 fast on each API (target was 243/242; 1 to 2 extra hits). Remaining 42 declines per API: function 16, trailing-token 8, select-option (FOR UPDATE / LOCK IN SHARE MODE) 6, comment scan 3, select-into 2, table-ref 2, one each of window, reserved-word, character scan, derived-inner-from, and `EXPLAIN WITH` (not-select). `EXPLAIN ... UNION` is declined deliberately because Peggy cannot parse it yet.
- Fixture routes (candidate): ast-only 1041, full 1356, peggy 1295 (control: 1038 / 1105 / 1549). 0 outcome mismatches, 0 guard failures.

### Timing (median ms per pass, 3 fresh process pairs per order, 3 warm-up passes, 5 samples >=250 ms)
Ratio = candidate/control. Order C->K / K->C.

| API | Group | Ratio |
| --- | --- | ---: |
| astify | markers | 0.023 / 0.025 |
| astify | literal twins | 0.966 / 0.992 |
| astify | EXPLAIN | 0.177 / 0.187 |
| astify | original fast hits | 1.024 / 1.007 |
| astify | full | 0.954 / 0.977 |
| parse | markers | 0.039 / 0.038 |
| parse | literal twins | 0.942 / 0.941 |
| parse | EXPLAIN | 0.183 / 0.184 |
| parse | original fast hits | 1.054 / 1.019 |
| parse | full | 0.914 / 0.910 |

Control-vs-control noise: medians 0.97 to 1.01, max up to 1.29 on the tiny groups. No repeatable regression on fast hits (the one 1.054 is not repeated in the other order). Raw data and scripts: `bench-results/timing/`. Control build and routes: `bench-results/control/`; candidate routes: `bench-results/candidate/routes/`. No speed experiment was reverted; step 4 (profiling the already-fast group) was not attempted.

### Correctness
- `npm run test:types:mysql` 1284/1284, `test:mysql:quick`, `typecheck:src`, `lint` pass; `grep any|unknown` on `types/mysql.d.ts` is empty.
- `bench/peggy-vs-release.mjs --only fixtures,edge,parse`: 0 differences (3,692 fixtures on both APIs, 10 edge, 25,610 workload parse). Every new spec passes on the release and the Peggy-only build.
- All new accepted statements were checked on local MySQL 8.4 (scratch db dropped).

### Intentional behavior changes vs control
- `EXPLAIN FORMAT=JSON|TREE|TRADITIONAL <select>` is accepted (AST `format` uppercase, absent on plain EXPLAIN); sqlify emits it.
- Backtick `` `*` `` column refs carry `quoted_star: true` (`ColumnRefItem.quoted_star?: true`) and sqlify as `` `*` ``. `COUNT(`*`)` and ``COUNT(t.`*`)`` now parse; `COUNT(t.*)` and wildcard anywhere in COUNT DISTINCT args are rejected.
- User variable names are always source strings (`Var.name: string`, new optional `Var.quoted`). 11 fixture ASTs in quoted-names-and-numeric-vars.sql change `name: 1` to `'1'`; three assertions in `quoted-names-and-numeric-vars.spec.ts` were updated accordingly.
- `PredicateExpr` type shared by Select/Update/Delete `where` and `Join.on`.

### Unresolved
- `EXPLAIN SELECT ... UNION SELECT ...` fails in Peggy (pre-existing, MySQL accepts it). The fast path declines it to match.
- MySQL also accepts `EXPLAIN` of UPDATE/DELETE/INSERT/REPLACE and `FORMAT` on those; not implemented (out of scope).
- `@01.`a`` is accepted by MySQL but still rejected by our grammar (pre-existing).
- In `predicate-guards.spec.ts`, `UPDATE t SET b = 2 WHERE 'hi'` and `DELETE FROM t WHERE 'hi'` are in the work order's probe list but MySQL 8.4 rejects them under strict sql_mode (truncation error at prepare); kept because the list requires them.
- ``COUNT(DISTINCT a, `*`)`` is accepted by MySQL; fast path sends comma lists to Peggy and the multi-arg quoted-star case has no dedicated test.
- Qualified quoted-star round trip is not AST-equal (the qualifier reparses as a backtick object, same as the control for `t.a`).
- `Binary.operator` / `Unary.operator` remain `string` (separate task).
- Timing: the 0.91 to 0.98 full-set gain is close to the noise maximum for `parse`; direction is the same in both orders.
- Nothing was committed.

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

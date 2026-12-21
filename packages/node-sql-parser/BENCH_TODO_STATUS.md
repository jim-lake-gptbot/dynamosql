# MySQL acceptance checklist

Open against `0093094`. Follow the [work order](BENCH_TODO.md) and [runbook](FAST_PARSER.md). Fill the candidate column from the final build. Keep raw logs in ignored `bench-results/`.

## Hint regressions

Use this as one comment, then test each of its four hints alone and between `BKA(a)` and `INDEX(a i1)`. Assert the entire ordered array, including the suffix. A parser-to-parser comparison cannot detect a shared decoder bug.

```sql
SELECT /*+ QB_NAME( outer_q ) RESOURCE_GROUP( grp )
           MAX_EXECUTION_TIME( 500 ) SET_VAR( sort_buffer_size = 16M ) */ 1;
```

```ts
[
  { name: 'QB_NAME', queryBlock: 'outer_q' },
  { name: 'RESOURCE_GROUP', group: 'grp' },
  { name: 'MAX_EXECUTION_TIME', value: 500 },
  { name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'number', value: 16, scale: 'M' } }
]
```

- Table-drive all 37 supported names from independent test data. Cover compact arguments, a single space immediately after `(`, tab, LF, CRLF, mixed padding and space before `)`. Include `JOIN_FIXED_ORDER( )`, quoted identifiers, scoped tables, index lists, strategies and quoted values containing spaces, commas and parentheses. Check required separators still hold.
- Run both `astify()` and `parse()` on release and standalone Peggy, with and without locations. Check values, guards, owner, location offsets against the actual input, sqlify and reparse. Probe native routing separately on release defaults. Verify the negative cases below with the trap off.
- `SELECT /*+ QB_NAME( q ) UNKNOWN(x) INDEX(t i) */ 1` retains only q. A bad first hint or empty body leaves no own `optimizer_hints` property. A comma between hint calls stops the list. An additional hint comment cannot replace or append to the first.
- `SELECT /* ordinary */ /*+ QB_NAME( x ) */ 1` has no hint. `EXPLAIN /*+ QB_NAME( x ) */ SELECT /*+ QB_NAME( y ) */ 1` keeps only y on the SELECT. Cover a misplaced malformed body, line and version comments, locking and duplicate-key clauses. Check placeholders, strings and ordinary index hints remain untouched.
- In the following query, require seed on `with[0].stmt.ast`, step on its `_next` and main on the root, with no other owners. Verify both APIs remain native.

```sql
WITH c AS (SELECT /*+ QB_NAME( seed ) */ 1 UNION ALL SELECT /*+ QB_NAME( step ) */ 2)
SELECT /*+ QB_NAME( main ) */ * FROM c;
```

## Partition regressions

- Reproduce with `insert.sql` #5, #12, #31–37, `replace.sql` #8–10 and #19, and `load.sql` #11. These are one-based fixture numbers at the starting commit. All 14 originals pass both APIs. All 14 serialized forms fail both APIs.
- Check single, multiple, mixed quoted and bare names, doubled backticks and no clause. Assert the exact names after the initial parse and every reparse. Include an INSERT with both a padded hint and a quoted partition list. Verify no partition name leaks into column metadata. Keep LOAD DATA checks safe in the scratch database.
- Check empty lists, trailing commas and arithmetic expressions against MySQL 8.4. For confirmed rejection cases assert syntax rejection, never a crash. Check server syntax without loading external data.
- Check formatting leaves inputs intact for `select.sql` #62, #694–695, `explain.sql` #56 and #73, `set.sql` #2 and `quoted-names-and-numeric-vars.sql` #14. Include both plain and hinted SELECT FROM DUAL. Preserve correct printed identifiers and assignment keywords.

## Final evidence

Record Node and ESLint versions, starting and candidate bundle hashes, commands, counts and timing spread. Report each API separately. Keep all existing cases and account for additions.

| Check | Starting evidence at 0093094 | Candidate |
| --- | --- | --- |
| Package-only lint and unmodified release build command | Isolated ESLint 8.57.0 reports seven BigInt errors. Maintainer lint passes. | Pending |
| Mocha and MySQL tests including strict checks | 1,762 passing, 1 pending and 1,758 passing respectively | Pending |
| Original positive corpus and rejections | 3,748 valid per API, 293 intended rejections per API, 10 edge inputs | Pending |
| Guards on serialized corpus | 14 failures per API despite stable SQL | Pending |
| Input mutation by sqlify | 221 of 3,748 per API, including added undefined keys | Pending |
| Hint names with inner padding | 4 of 37 lose data on both builds | Pending |
| Existing placements | 2,413 generated, 22 prehinted, 23 extras | Pending |
| Generated QB_NAME with one inner space | 0 of 2,413 retained per API. 2,125 astify and 2,120 parse native controls fall back | Pending |
| Native routes and AST-only restarts | Original compact set has 2,170 astify and 2,165 parse fast plain controls | Pending |
| Paired production timings and candidate hint cost | Use saved 0093094 build | Pending |
| Installed tarball, six runtime entry points and strict consumer | Repeat with corrected cases | Pending |

Mark **ready** only with all required commands passing, zero unexpected rejects, crashes, guard failures, mutations, missing or misplaced valid hints, new fallbacks or restarts, and no reproducible plain-query slowdown. Otherwise mark **blocked** and give the exact failing command, SQL or fixture ID, API, route, expected and actual field. Distinguish unrun checks from passes.

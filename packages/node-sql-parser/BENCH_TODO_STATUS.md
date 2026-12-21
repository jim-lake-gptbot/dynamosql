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

## Progress log (candidate work, in progress)

Node v24.22.1, ESLint 8.57.0. Control saved in `bench-results/control-0093094.*` (mysql.js sha256 2876d6f6...bb33).

Done and verified:
- Hint reader: `openParen` skips whitespace after `(`; redundant skips removed. 91 structured-hints tests pass (release and Peggy).
- Partition: `insert_partition` now reuses `table_partition`. LOAD DATA column list no longer swallows `PARTITION (...)` (found by tests, MySQL 8.4 rejects `PARTITION ()` and `PARTITION (1+1)`). 32 partition tests pass.
- sqlify no longer mutates inputs (`column.js`, `assign.js`). 9 no-mutation tests pass.
- `.eslintrc` has `es2020` env. Isolated ESLint on `src/optimizer-hints.js`, `column.js`, `assign.js` is clean.
- `optimizer-hints.d.ts` aliases the public types. `test:types:mysql:strict` passes.
- `test/insert.spec.js`: the old "insert partition expr" case (`partition(date = 20191218, id = 2)`) is now asserted as a rejection. MySQL 8.4 returns error 1064 for it. Mocha: 1,762 passing, 1 pending.
- `bench/roundtrip.mjs`: 3,748/3,748 per API with guards before and after printing and strict mutation check. `corpus-types.mts` passes.
- `bench/hint-placements.mts`: 4,871 pairs per API (2,413 compact, 2,413 padded, 22 prehinted, 23 extra), 0 failures. Open note: 2 cases per API have a plain control that falls back while the hinted twin stays fast (not a failure by the rules, not investigated).

Pending: hint-overhead routes and timing, final commands, installed-package check.

## Final candidate results (second pass, after the types-follow-output rule)

Node v24.22.1, ESLint 8.57.0. Control `mysql.js` sha256 `2876d6f6ac91d4e8e07453f6af9ec10a8779593f688d7722547bacb3761fbb33` (unchanged). Candidate `build/mysql.js` sha256 `e0f446c26b7fd098d632a76011d78d382b2f050470db35d052b46b7ab3000edd`.

Rule applied: `AGENTS.md` now says the types are not locked and parser output must match them, fixed by editing `types/mysql.d.ts`. Delete types follow the real output.

| Check | Candidate |
| --- | --- |
| Package-only lint and unmodified release build | Isolated ESLint on `src/optimizer-hints.js` clean. `npm run build` exit 0. |
| Mocha and MySQL tests including strict checks | Mocha 1,762 passing, 1 pending, 0 failing. `test:types:mysql` 1,875 of 1,875 pass. `test:types:mysql:strict` exit 0. No `any` or `unknown` in `types/mysql.d.ts`. |
| Original positive corpus and rejections | `corpus-types.mts` exit 0, 3,748 valid per API, 0 reject, type or crash failures. |
| Guards on serialized corpus | `roundtrip.mjs` 3,748 of 3,748 per API, 0 failures. Failures now name the field. `guard-selftest.mts` proves it. |
| Input mutation by sqlify | 0 (strict deep equality, no exemption). |
| Hint names with inner padding | 0 of 37 lose data. 91 structured-hints tests pass. |
| Existing placements | `hint-placements.mts` 4,877 pairs per API (2,416 compact, 2,416 padded, 22 prehinted, 23 extra), 0 failures. `hint-placements-negative.mts` catches 4 of 4 deliberate corruptions. |
| Native routes and AST-only restarts | `hint-overhead.mts routes` 0 failures, 0 new fallbacks, 0 new plain restarts, 0 hint-induced restarts. |
| Paired production timings | Plain candidate/baseline medians 0.944 to 1.008 by category. Baseline-vs-baseline noise 0.95 to 1.05. No plain slowdown. Compact hinted over plain on the candidate 1.05 to 1.12, reproduced in the rerun (`bench-results/hint-overhead-timing.final.out`), so it is stable. The hinted text is longer and the reader decodes it, which plain SQL does not pay. |
| Installed tarball, six runtime entry points and strict consumer | 68 checks pass on each of the six entry points. The strict consumer compiles with exit 0 and now narrows DELETE tables without `'table' in` checks. |

### Resolved in this pass
- `DELETE FROM dual` and `DELETE a FROM dual` were accepted. MySQL 8.4 rejects them (1064), so the grammar now rejects them.
- `DELETE FROM a, b USING (a JOIN b ...)`, `DELETE FROM a USING (a)` and `DELETE FROM a USING ((a JOIN b ...))` crashed with `items.forEach is not a function`. MySQL 8.4 accepts all three. They now parse and print, and are in `test/types/mysql/delete.sql`.
- `Delete` is a union of three forms. Its `from` and `using` allow the array or the parenthesized group object the parser emits, and `Dual` is removed. `BaseFrom` has `type?: never`. The guard accepts all real forms and rejects mutated `table`, `from` and `using`.
- The two cases per API where the plain form falls back and its hinted twin stays native (`optimizer-hints.sql#13@root:6`, compact and padded) are benign. The fast lexer declines ordinary `/* */` comments, and after a valid hint it skips them like Peggy. The hinted AST equals the Peggy reference.
- `test/insert.spec.js` insert-partition-expr case now asserts rejection (MySQL 8.4 error 1064).
- LOAD DATA `PARTITION (...)` was read as a function column. Fixed with a lookahead.

### Still open
- The 5 to 11% cost of hinted over plain is measured and stable, but I did not try to reduce it.
- The root and MySQL `AST` unions are not interchangeable (the root `Alter` lacks `keyword`). That is the root entry's type, outside the MySQL scope.

Status: **ready**.

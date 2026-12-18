# Before measuring parser changes

Work in `packages/node-sql-parser`. Save an untouched release and its T26 results using the [runbook](FAST_PARSER.md). Commit regression tests and correctness fixes separately from performance work.

## 1. Preserve literal NULs in column lists

- [ ] Add these failing cases to [b84](difftest/b84.mts). JavaScript interprets `\u0000` as one actual NUL in the SQL.

```js
const options = { database: 'MySQL' }
const sql = "SELECT 'a\u0000b', 'a::b'"
assert.deepStrictEqual(parser.parse(sql, options).columnList,
  ['select::null::a\u0000b', 'select::null::a::b'])

const nested = "SELECT 'a\u0000b' FROM (SELECT 1) d"
assert.deepStrictEqual(parser.astify(nested, options).from[0].expr.columnList,
  ['select::null::a\u0000b'])
```

- [ ] [parseItem](src/mysql-fast/select.ts) records string values as columns. [publicColumnList](src/mysql-fast/ast.ts) replaces every `QSEP` with `::` and then deduplicates. The first case loses an entry. The second corrupts the nested AST. Store qualifier boundaries explicitly, e.g. public text plus start/end offsets. Update every producer, alias lookup, qualifier check and nested snapshot. Rewrite only the qualifier. Deduplicate final public strings in first-seen order. No sentinel can stand for arbitrary string data.
- [ ] Compare both APIs and list helpers to frozen Peggy and the T29 fixture. Assert fast hits. Include repeated NULs, the two SQL characters `\0`, empty and repeated values, backticks, `::` collisions, nested IN, derived tables and final semicolons. Scope leak checks to inputs without legitimate NULs.
- [ ] Retain b84’s independent expectation for `` SELECT `constructor::x`.a, a LIKE -0x01 FROM t AS `constructor::x` ``. Both APIs must resolve the alias correctly and return unary minus over hex `01` with no inferred alias.

## 2. Make the checked verdict reproducible

- [ ] [The semantic sweep](bench/investigation/task15-semantics.mjs) reruns both parsers on mismatches. Capture each outcome once and derive the diff and approval record from those same values. Test a parser whose first result is wrong and second would pass. Reject it and assert one call per side. Keep strict comparison usable without the approvals file. Checked mode must fail closed.
- [ ] Verify the exact five dangling `||` inputs in [the pins](bench/approved-corrections.json) against MySQL 8.4. Record server version, session SQL mode, SQL and response. With `PIPES_AS_CONCAT` off, compare `SELECT 0 && 1 || 1` to `(0 && 1) OR 1` and `0 && (1 OR 1)`. Check the corpus tree directly since `1 && 0 || 1` masks the grouping. MySQL establishes syntax and precedence. Test Peggy’s exact expected tokens, message, location and found value locally. Mark unavailable server checks unverified and continue independent work.
- [ ] Add `checked-gate-selftest.mts`, `control-loader-check.mts` and `exp3-parity.mts` to `difftest:b`. Use [the shared loader](difftest/control-loader.mts) in `difftest/t29-time.mts`. Test with an empty `bench-results/`. Try a clean build of `6b9c5b723450600544c9843141dea729f64e1ba8` in a temporary worktree using its lockfile. Record tool versions and compare the fixture hash. Report any mismatch without repinning.

Run the [checks](FAST_PARSER.md#checks) and save a fresh post-fix control for the [speed queue](BENCH_TODO.md).

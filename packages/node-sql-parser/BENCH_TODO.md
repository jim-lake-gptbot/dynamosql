# Make MySQL parsing faster from 3705605

Implement and measure changes in `packages/node-sql-parser/` on `fast-parser`. Start with [the run commands](FAST_PARSER.md). Keep a short [measurement record](BENCH_TODO_STATUS.md). [The review](FAST_PARSER_STATUS.md) gives the starting numbers. Finish as many independent improvements as possible. A losing experiment, an unavailable corpus, or hitting one target is no reason to stop the others.

## 1. Fix two regressions while removing repeated dispatch work

Add focused tests on both APIs against a fresh standalone Peggy build before optimizing. These examples differed on the native source at `3705605`. The previous native reader declined them.

| Input | Required result |
| --- | --- |
| `SELECT 1 -- hi;` | One SELECT object. The semicolon is inside the line comment. |
| `INSERT INTO t VALUES (1) #;` | One INSERT object. Check `parse().ast` as well as `astify()`. |
| `/* application client */ SELECT /*!90000 x */ /*+ QB_NAME(q) */ 1` | No optimizer hint on the SELECT. |
| `EXPLAIN FORMAT=JSON SELECT /*!90000 x */ /*+ QB_NAME(q) */ 1` | No hint on the child SELECT. |

- In [mysql-fast.ts](src/mysql-fast.ts), `stripClientWrapping` removes the last semicolon before the scanner can see the line comment. Let lexical context decide whether it terminates SQL. Keep real terminators returning an array. Cover LF/CRLF before the delimiter, quoted markers, `1--2;`, ordinary block comments and multiple statements. Avoid a new full scan of every statement.
- [version-comments.js](src/version-comments.js) records marks in original coordinates. [TokenStream.readHints](src/mysql-fast/tokens.ts) consults them using offsets in sliced inputs. Preserve absolute offsets through leading comment removal and EXPLAIN slicing. Check short and long prefixes, skipped and executed version comments, a genuine hint, and a following clean call. A safe decline on a rare ambiguous boundary is preferable to attaching a wrong hint.
- `astOnly` already checks options, expands version comments, strips wrapping and finds the verb. Writes and restarted SELECTs do all of that again in `tryFastRoute`. Share the prepared input and verb, keep the untouched original for Peggy, and measure this change separately. Update affected bundle instrumentation anchors in both route reporters. Still require exactly one final route per call.

## 2. Close the 10,000-row INSERT gap

Target **100× vs the original parser** at 1,000 and 10,000 mixed rows on each API. At the prior baseline, 10,000 rows need about 4.87 ms, down from 6.60 ms. Measure the actual budget on this host. Keep single-row writes, parameters, numeric-only rows and late expressions fast.

1. In [insert.ts](src/mysql-fast/insert.ts), try consuming a run of plain literal tuples directly across `), (`. Today every row still compacts with `splice`, calls `seekTo` and tokenizes the closing parenthesis, comma and next opening parenthesis. Start at the first known opening parenthesis. Commit each completed row once. On an uncertain delimiter or nonliteral, resume on that row or cell without rescanning earlier rows. Keep the general reader for ROW prefixes, comments, expressions and tails. Preserve the previous token context, scan failures and error offsets. Avoid changing standalone VALUES semantics.
2. Profile 10,000 rows again. Separately try removing temporary cursor result objects and avoiding slice/uppercase for NULL and DEFAULT with exact ASCII boundaries. Measure decimal conversion and string decoding before specializing either. The old mixed case repeats one decimal. Use `varied` as a second check. Retain exact numeric text, signed zero, bigint, quotes, Unicode and escapes.
3. Measure `expr`, which puts arithmetic near the front of **every** row. If costly, resume the literal cursor after the expression consumes a proven delimiter. Verify nested function commas, scalar subqueries, hints, aliases, ON DUPLICATE KEY UPDATE, REPLACE, width errors on the last row, invalid tails, AST independence and reuse after failure. Keep token memory bounded by one row. Report peak RSS separately from retained heap.

## 3. Reduce cost on common statements

**Target 100× on the full frozen workload.** Track DML alone and both APIs separately. Prioritize measured milliseconds saved per pass. Do not spend this round expanding the grammar or chasing a fixture count that is already green.

1. Profile warmed, uninstrumented SELECTs and the mixed pass. In [select.ts](src/mysql-fast/select.ts) try a short path for the most frequent simple projection, FROM and predicate shapes observed. Share existing AST constructors and expression rules. Measure reducing repeated `current()`/`at()` calls, speculative branches, eager arrays and maps and unconditional token construction in [scanner.ts](src/mysql-fast/scanner.ts). Keep hidden metadata checks that affect acceptance. Avoid a second full parse for near misses. Compare simple and complex reads separately.
2. For `parse`, profile `finishColumnList`, `refreshEntries` and [publicColumnList](src/mysql-fast/ast.ts). Try no-escape paths before splitting strings, no-op qualifier rewrites and linear first-seen deduplication for wide projections. Preserve alias order, duplicate removal, escaped NUL, literal `::`, nested queries and exact list order. Keep `astify` free of unnecessary metadata work.
3. Classify the real Peggy calls by reason, API, family, acceptance and cost using an **untimed** trap pass. Optimize the most expensive valid DML groups. Avoid redundant SELECT/set-operation attempts where a decline is inevitable. Keep invalid SQL on its correct error path. Measure any early bypass on ordinary hits too. The old 144 declines overlap the 207 restarts. Do not count them twice. The 157 native UNION restarts alone cost little.
4. Reprofile after each meaningful win. Try the next largest shared cost, including non-DML when it materially limits the whole pass. Leave specialized DDL work behind the DML priorities. No result caching, benchmark-specific branches, weaker validation or API changes. Keep only repeatable wins with no material regression elsewhere.

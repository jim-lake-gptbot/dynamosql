# MySQL fast parser implementation order

Work in `packages/node-sql-parser/` on `fast-parser`. Use [the commands](FAST_PARSER.md) and update [the results](BENCH_TODO_STATUS.md). Implement and test changes in this run. Continue through the list when a particular idea loses or a form needs more research. Leave DDL optimization until DML is complete.

## 1. Make large INSERT … VALUES fast first

Target **100× the original parser** for 1,000 and 10,000 mixed rows on both public APIs. Measure each size and API separately. Also target 100× on the full workload in step 3. Track improvement over the starting release separately. Keep a change only when repeated measurements beat noise without a material regression on small writes or reads.

1. Capture the control. Profile one warmed 1,000-row case outside timing. Separate scanning, expression dispatch, numeric conversion, token retention and AST allocation. Check time per cell and peak RSS as rows grow. Avoid an unrelated lexer rewrite.
2. In [insert.ts](src/mysql-fast/insert.ts), try a literal-only loop after the existing header recognizes VALUES. Share it with REPLACE. Emit the final `expr_list` and value nodes directly. Start with `?`, NULL, DEFAULT, simple integers and strings. A value qualifies only when the next significant character is a comma or closing parenthesis. `1+2`, adjacent strings and function calls must stay expressions. Reuse [scanner](src/mysql-fast/scanner.ts) and [numeric](src/mysql-fast/number.ts) semantics. Try skipping BigInt conversion for provably safe short integers.
3. Measure removing the per-cell `peekAt(1)` and general `parseExpr()` work separately from avoiding [TokenStream.buffer](src/mysql-fast/tokens.ts) growth. For a direct cursor, start at the consumed token end, account for buffered lookahead, and synchronize once at a proven boundary. Keep completed rows and resume the ordinary native reader at the first unsupported cell or row. Keep the original text for a genuine Peggy decline. Profile `late` to catch reparsing a large prefix. Keep temporary storage bounded on simple rows. The returned AST necessarily grows with the input.
4. Reuse existing width checks, metadata, hints, row aliases, ON DUPLICATE KEY UPDATE and end checks. Preserve the failing row number. No SQL splitting on commas or parentheses, AST caching, shared mutable nodes, reduced output, benchmark-specific dispatch or accepting a valid prefix of bad input.

Prove the optimized loop actually runs with a temporary counter or profile. The Peggy trap alone cannot distinguish it from ordinary native parsing. Check first, middle and last cells with escapes, doubled quotes, embedded punctuation, Unicode, signed zero, safe-integer boundaries, decimals, exponents, hex, bits, parameters, empty rows, expressions and subqueries. Include a very late malformed row, missing close, unterminated string, extra comma, trailing junk and width mismatch. Test an immediate good call on the same parser after each error. Mutate a returned row and verify other rows and later calls are independent.

## 2. Eliminate native DML gaps

Use `bench/dml-routes.mjs` to work by reason and fixture ID. For each group, pin one success and nearby invalid cases, implement the shared production, rerun focused tests and recount. Carry on past the first win. Read the implementation before trusting old comments. INSERT SELECT and some row aliases already work.

| Order | Native work |
| --- | --- |
| INSERT / REPLACE | Cover PARTITION before columns, SET and SELECT, VALUE, ROW including empty rows, SET row aliases, qualified assignments and the remaining comment and variable cases. Preserve row prefixes and duplicate-key restrictions. |
| UPDATE / DELETE | Reuse join and partition readers. Cover modifiers, aliases, repeated tables, comma and joined targets, USING, explicit wildcards, CTEs and correlated predicates. Preserve target identity, hints and single-table LIMIT restrictions. Keep the existing DELETE matrix green. |
| SELECT and shared expressions | Prioritize measured fallback cost. Check joins and groups, nested and correlated queries, set operations, casts, variables, comments and locking reads. Route WITH by its outer statement. Keep ordinary comments, version comments and optimizer hints distinct. |
| Other DML | Add standalone TABLE and VALUES ROW, CALL and LOAD DATA for supported grammar. Reuse expression, table and assignment readers where compatible. Parse file names as data only. Inventory any remaining MySQL DML commands outside the grammar separately. |

The goal is native coverage of **all supported MySQL DML** through `astify` and `parse` with default options. Check [the grammar](pegjs/mysql.pegjs) against dispatch in [mysql-fast.ts](src/mysql-fast.ts). Exercise each production and significant combination beyond the positive fixtures, including hints, nested forms, terminators and batches. Track unsupported grammar separately. Zero fixture misses alone cannot establish completeness. Keep fallback for unproven cases and nondefault options.

## 3. Measure the whole workload and optimize the remaining cost

The committed timing driver still expects a 25,610-call baseline oracle. The current manifest has 28,142 calls. `bench/route-report.mts` also hardcodes the old count. Check identities before expensive runs. After the insert work, make timing reproducible on the verified current manifest. Use the unchanged, hash-checked `bench/baseline/mysql.mjs` to collect its own untimed expected outcomes for that manifest in `bench-results/`. Key them by both hashes and validate timed totals. Keep candidate correctness checks independent. Preserve the original oracle and reference files. Derive route counts from the verified manifest.

Measure all calls in order, including repeats, failures and fallbacks. Report the full `astify` ratio and DML-only breakdown separately. Set the reporting target to 100×. Identify the largest remaining contributors by frequency × measured cost, including SELECT restarts, then implement and remeasure the best remaining changes. If the goal is missed, quantify the gap and the remaining bottleneck. A partial, verified improvement is useful.

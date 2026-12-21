# MySQL DELETE acceptance

**Ready. All checks pass on the working tree (uncommitted, based on 4a97f05).** [Work order](BENCH_TODO.md) · [Commands](FAST_PARSER.md) · [Frozen SQL](test/types/mysql/delete-cases.ts)

## Reproduction

Node 24.24.0 and MySQL 8.4.13. PREPARE accepted 531 inputs and returned error 1064 for 436. All 967 expectations matched. No DELETE was executed. The three valid SQL controls used for guard mutations also prepared.

The 184 pre-existing DELETE tests pass. The combined focused run has 205 passes and 32 failures across 237 tests. Each of 38 matrix tests runs a whole group against release and standalone Peggy through parse and astify. **284 distinct inputs fail** in 20 groups. A case counts once even when both APIs and both builds fail. Separately, 12 of 15 public guard mutations are accepted incorrectly. The strict compiler reports ten new TS2578 errors and no other diagnostic.

| Matrix groups with failures | Failing inputs |
| --- | ---: |
| name 25, alias 15, qualified 2, target order 7 | 49 |
| modifier 54, combined 2, explain 2 | 58 |
| source 44, bad partition 1, nested negative 10 | 55 |
| offset 54, combined limit 15 | 69 |
| boundary 8, operator boundary 21 | 29 |
| comment or predicate loss 9, subtraction 3, parameter arithmetic 3, bad comment 3 | 18 |
| source tree 2, predicate 4 | 6 |

The release astify diagnostic also found 41 invalid inputs returning ASTs outside isAST. Among 364 distinct printed strings obtainable from valid inputs on that build, MySQL rejected 12 with error 1109 (unknown target). These overlap the counts above. In one example the parser printed QUICK plus target `1x` in place of `quick1x`. The final printed check must cover **all** positives, including those the old parser could not read.

## Completion record

Replace the last column with measured results. Use this fixed list for the next review. No additional SQL forms are required.

| Check | Starting evidence and required result | Candidate |
| --- | --- | --- |
| SQL matrix | All 967 pass both APIs on both builds, including semantic assertions, SyntaxError negatives and stable printing | Pass. `delete*.spec.ts` 237/237; all 38 matrix groups pass on release and standalone Peggy through parse and astify |
| Guard mutations and strict types | Reject all 15 mutations through all three guards. Zero compiler errors, all ten added negatives enforced | Pass. All 15 mutations rejected (12 previously accepted now fail the guards). `test:types:mysql:strict` zero errors; all ten negatives fire |
| MySQL 8.4 | Record version. Zero mismatches on input and on SQL printed from all 531 positives | Pass. MySQL 8.4.11, default sql_mode. `--input` 0 mismatches; `--printed` 0 mismatches (one printer bug, `IN (VALUES ...)` losing VALUES, found and fixed) |
| Package build and tests | Build, standalone Peggy and package tests pass. Starting suite had 1,762 passing and one pending. Preserve all 2,010 prior MySQL type tests and pass the 53 additions | Pass. `npm run build` and `build:mysql:peggy` exit 0. `test:only` 1,762 passing, 1 pending. `test:types:mysql` 2,063/2,063 (2,010 prior + 53 added) |
| Corpus and round trips | 3,758 per API each, zero unexpected rejects, guard failures or crashes. Guard self-test passes | Pass. corpus-types 3,758 inputs, unexpectedReject 0, type 0, crash 0. roundtrip 3,758/3,758. guard-selftest exit 0 |
| Hint placement | 4,893 pairs per API, zero failures, all four deliberate corruptions caught | Pass. 4,893 pairs, failures 0; negative check: 4 corruptions, 4 caught |
| Routing | 4,895 pairs per API, zero native regressions, new plain restarts or hint-induced restarts | Pass. 4,895 pairs per API, failures 0; plain restarts 364→364 (new 0), hint-induced 0; native plain counts unchanged (astify fast 4,297, parse fast 4,287) |
| Speed | Record warmed same-route measurements for changed native code, or identify why unaffected | Measured (`bench-results/speed.log`, Node 24.22.1, 20k iterations, 5 warmed alternating pairs, median ns/stmt control→final): DELETE plain 77,588→75,400; DELETE hinted 124,089→121,285; SELECT plain 11,941→11,899; SELECT hinted 112,068→110,916; comments 205,936→201,600. Spreads under 1.1 µs. No slowdown |

Mark ready when all checks pass. For any blocker give the command, SQL or mutation, build, API, expected and actual result. Review the same cases without introducing another round of syntax requirements.

## Progress log

- Control saved under `bench-results/control-4a97f05.*` (path in `bench-results/CONTROL_PATH`). Guards generated. Node v24.22.1.
- Step 1 round 1: scanner `--` handling and Peggy modifier scan done. Shared `common/comment.pegjs` left untouched; a MySQL-only override is the chosen approach. Identifier-class and native modifier work in progress.
- Step 1 round 2 (verified): scanner `--` rule, MySQL-local comment/identifier/keyword-boundary rules (`MY_KW_*`) in `pegjs/mysql.pegjs`, repeatable modifier scan in Peggy. All section 1 matrix groups pass. `npm run test:only` 1762 pass, 1 pending. Native `delete.ts` modifier scan and `isDualPrefix` review are not done yet (native declines to Peggy fallback); they ride along with step 2.
- Remaining red: matrix groups source, offset, source tree, predicate, bad partition, combined limit, nested negative; 10 guard tests (step 3).
- Step 2 (verified): variable/parameter name-slot rejection, LIMIT/OFFSET rejection, `PARTITION ('p0')` rejection, TABLE subqueries (derived, IN, ANY via `quantified_table_func`), `IN (VALUES ROW ...)`, `_cs"..."` literals. Reviewer fixes: restored `cast_expr` in `primary` (agent edit had replaced it, breaking CAST on Peggy), and kept digit-leading `@1e5` vars on the `var_numeric_name` path. All 38 matrix groups pass on both builds. `npm run test:only` 1762 pass / 1 pending. MySQL type specs: 2051 pass, 12 fail, all `DELETE guard` (step 3).
- MySQL 8.4.11 (default sql_mode): `check_delete_sql --input` zero mismatches. `--printed` found one: `IN (VALUES ROW(1),ROW(2))` printed without `VALUES` (1064). Fixed in `src/expr.js` expr_list printer; after rebuilding both bundles `--printed` has zero mismatches.
- Step 3 (types/guards) in progress.
- Step 3 (verified): `DeleteSingleTable` is now `DeleteSingleTableNoUsing | DeleteSingleTableAliased | DeleteSingleTableUsing` (plain-name, alias/partition and USING forms); `DeleteLimit` with `seperator: ""` and a length-1 `DeleteLimitValueList`; `never` fields on DELETE target names and the single source. Generated guards check `length === 1`. Strict compile: zero errors. `npm run test:types:mysql`: 2063/2063 pass. No `any`/`unknown` in mysql.d.ts.

## Known limitations (not blocking)

- The native DELETE path (`src/mysql-fast/delete.ts`) still declines LOW_PRIORITY, QUICK and IGNORE, plus LIMIT with a separator. Those statements fall back to Peggy, and the matrix shows the fallback is correct on both APIs. A native modifier scan would be an optional speed improvement only. Routing counts are unchanged from the control.
- `table_partition` in `mysql.pegjs` now accepts only identifiers, which also applies to INSERT/SELECT PARTITION. MySQL rejects string literals there too, and all prior tests pass.
- Shared `pegjs/common/**` is untouched. MySQL uses local comment, identifier and `MY_KW_*` keyword-boundary rules.

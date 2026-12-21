# MySQL DELETE acceptance

**Open. Tests intentionally fail on 4a97f05.** [Work order](BENCH_TODO.md) · [Commands](FAST_PARSER.md) · [Frozen SQL](test/types/mysql/delete-cases.ts)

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
| SQL matrix | All 967 pass both APIs on both builds, including semantic assertions, SyntaxError negatives and stable printing | Pending |
| Guard mutations and strict types | Reject all 15 mutations through all three guards. Zero compiler errors, all ten added negatives enforced | Pending |
| MySQL 8.4 | Record version. Zero mismatches on input and on SQL printed from all 531 positives | Pending |
| Package build and tests | Build, standalone Peggy and package tests pass. Starting suite had 1,762 passing and one pending. Preserve all 2,010 prior MySQL type tests and pass the 53 additions | Pending |
| Corpus and round trips | 3,758 per API each, zero unexpected rejects, guard failures or crashes. Guard self-test passes | Pending |
| Hint placement | 4,893 pairs per API, zero failures, all four deliberate corruptions caught | Pending |
| Routing | 4,895 pairs per API, zero native regressions, new plain restarts or hint-induced restarts | Pending |
| Speed | Record warmed same-route measurements for changed native code, or identify why unaffected | Pending |

Mark ready when all checks pass. For any blocker give the command, SQL or mutation, build, API, expected and actual result. Review the same cases without introducing another round of syntax requirements.

# DELETE acceptance checklist

**Open.** The supplied tests fail intentionally against `9838647`. Use the [work order](BENCH_TODO.md) and [verification commands](FAST_PARSER.md). Replace pending entries with results from the final build.

## Reproduced failures

[delete-forms.spec.ts](test/types/mysql/delete-forms.spec.ts) runs SQL checks through astify and parse on the release and standalone Peggy bundles. Each SQL failure below reproduces four times.

| Failure on the starting parser | Count | Required behavior |
| --- | ---: | --- |
| Five wildcard target cases rejected | 20 | Keep names and order through printing and reparse, including aliases and a padded hint |
| Two USING DUAL cases and a derived target accepted | 12 | SyntaxError, never an AST outside the public union |
| Parenthesized target list crashes at t.forEach | 4 | SyntaxError |
| Hybrid target list plus statement USING accepted | 4 | SyntaxError. Keep JOIN USING valid |
| Five multi-table ORDER BY or LIMIT cases accepted | 20 | SyntaxError. Keep single-table ordering and limits valid |
| Two real ASTs match overlapping variants | 2 | Exactly one matching DELETE guard per real AST |
| Empty lists, mixed forms and false addition reach public guards | 5 | All three guards reject each mutation |

All DELETE specs together start at **66 passing and 67 failing**. The five wildcard cases without their suffixes passed all 20 control checks. The [compile tests](test/types/mysql/strict-types.check.ts) separately report **six TS2578 errors** because the declarations permit the invalid combinations. Keep those negative assertions. The strict command must eventually pass with no unused directives.

## Final evidence

| Gate | Starting point | Candidate |
| --- | --- | --- |
| MySQL 8.4 syntax check | Manual consulted. No live server available in the test-authoring environment. | Pending |
| DELETE specs and strict compile | 67 runtime failures and 6 compile failures | Pending |
| Release build and standalone Peggy bundle check | Passed | Pending |
| Mocha | 1,762 passing and 1 pending | Pending |
| MySQL suite with freshly generated guards | 1,875 passing before these regression tests | Pending |
| Original corpus and printed SQL on both APIs | 3,751 valid per API, zero guard failures or mutations | Pending |
| Rejected inputs and edge cases | No unexpected results | Pending |
| Placement, owner and negative checks | 4,877 pairs per API, four deliberate corruptions caught | Pending |
| Routes and restarts | 4,879 pairs per API including two additional joins | Pending |

Record Node version, MySQL version, bundle hashes and any fixture count changes. Mark **ready** only after all new tests and prior checks pass, including zero invalid public outputs, crashes, new native declines or hint-induced restarts. Otherwise report **blocked** with the command, input, API, build, expected and observed result. Keep missing checks visible. No tests outside this package.

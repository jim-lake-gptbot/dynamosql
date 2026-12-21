# DELETE acceptance checklist

**Ready.** All DELETE tests and prior checks pass on the final build. Work order: [BENCH_TODO.md](BENCH_TODO.md). Commands: [FAST_PARSER.md](FAST_PARSER.md).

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
| MySQL 8.4 syntax check | Manual consulted. No live server available in the test-authoring environment. | 8.4.11 via PREPARE in a scratch schema. Every valid case prepares. Every syntax negative gives 1064. `` DELETE `dual` FROM `dual` `` gives 1146 (missing table), so it is syntactically valid |
| DELETE specs and strict compile | 67 runtime failures and 6 compile failures | 184 passing, 0 failing. Strict compile clean, no unused directives |
| Release build and standalone Peggy bundle check | Passed | Passed. `build/mysql.js` sha256 `892b90cb…14c9`, Peggy `ed4280c9…b314b`, no fast-parser markers |
| Mocha | 1,762 passing and 1 pending | 1,762 passing and 1 pending. One run hit a 100 ms timeout in the Trino deep-nest test, which passed on rerun |
| MySQL suite with freshly generated guards | 1,875 passing before these regression tests | 2,010 passing, 0 failing |
| Original corpus and printed SQL on both APIs | 3,751 valid per API, zero guard failures or mutations | 3,758 valid per API (7 new fixtures), 0 type failures, 0 crashes. Round trip 3,758 of 3,758 on both APIs |
| Rejected inputs and edge cases | No unexpected results | 0 unexpected rejects, 0 crashes. Guard self-test OK |
| Placement, owner and negative checks | 4,877 pairs per API, four deliberate corruptions caught | 4,893 pairs per API, 0 failures. 4 of 4 corruptions caught |
| Routes and restarts | 4,879 pairs per API including two additional joins | 4,895 pairs per API, 0 failures. 0 new plain restarts, 0 hint-induced restarts |

Node v24.22.1, MySQL 8.4.11. Fixture count went up by 7 (new `delete.sql` statements). The native DELETE path in `src/mysql-fast/delete.ts` is unchanged. It accepts only plain `DELETE FROM tbl` and declines every other form, so its output already matches `DeleteSingleTable`. No timing comparison was needed.

### Resolutions

- **Grammar.** `delete_stmt` now dispatches to three disjoint forms in `delete_body`. Multi-table targets use a dedicated `delete_target_list` of names with an optional `.*`, and the suffix is not kept. That change rejects parenthesized lists, aliases, unquoted DUAL and `@var` before iteration. The single-table path is the only one that takes ORDER BY or LIMIT, and it now also rejects a derived table. DELETE modifiers are limited to LOW_PRIORITY and QUICK, because MySQL rejects HIGH_PRIORITY and DELAYED with 1064 and the old shared rule accepted them.
- **Types.** The types were edited to match the output. `DeleteTargets` has `using`, `orderby` and `limit` set to `null`, and its targets are `DeleteTargetName` (`as: null`, no `addition`). `DeleteFromTargets` needs two or more targets, since one target with USING produces `DeleteSingleTable`. `DeleteSingleTable` has exactly one target and one `from` entry. `priority` is `DeletePriority[]`.
- **Guard generator limits.** In the installed ts-auto-guard, a rest tuple `[T, ...T[]]` checks index 1 as well, which rejects one-element lists. A tuple `[T]` checks no length, and generic aliases produce broken guards. Non-empty and exact-length lists are therefore written as concrete `T[] & { 0: T }` and `T[] & { 0: T; length: 1 }` aliases. Those generate `every`, index and length checks. The mutation tests cover a second, a third and an extra entry.
- **Printer.** No change needed. `deleteToSQL` reprints every form, and the reparse tests pass without mutating the AST.

Mark **ready** only after all new tests and prior checks pass, including zero invalid public outputs, crashes, new native declines or hint-induced restarts. Otherwise report **blocked** with the command, input, API, build, expected and observed result. Keep missing checks visible. No tests outside this package.

# MySQL guard audit and verification

Run from `packages/node-sql-parser` with Node 24 and the package lockfile. Use `npm ci` on a fresh checkout. See the [work order](BENCH_TODO.md) and [starting evidence](BENCH_TODO_STATUS.md). Keep local logs and large reports in ignored `bench-results/`.

## Reproduce the audit

1. Build with `npm run build:mysql` and regenerate with `npm run generate:guards:mysql`. The [generated guards](test/types/mysql/types.guard.ts) come from [types/mysql.d.ts](types/mysql.d.ts). Edit the declarations and regenerate.
2. Visit the final `inputs` arrays of b1 through b24 in numeric order with default seeds. Include fixed, generated and corpus-derived inputs. Deduplicate exact SQL strings across suites for this audit only. Preserve whitespace, case and terminators. Do not deduplicate the differential or state-reuse tests.
3. Create one release parser and call `parser.astify(sql, { database: 'MySQL' })` for each input. Count rejected inputs separately. Fail on unexpected exceptions. Apply `isAST` to each statement via [eachAst](difftest/guard-util.mts). Count a SQL string once if any statement fails. Compare each miss directly with the Peggy-only build and inspect the smallest example.
4. For regression cases check `parse().ast`, `isTableColumnAst`, relevant statement guards and negative mutations. Exercise both builds. Preserve top-level lists and prevent nested lists from returning. Reuse the audit inputs in the exhaustive tests without creating another saved corpus.

| Starting SQL | Inspect |
| --- | --- |
| `SELECT ALL 1`, `SELECT DISTINCTROW 1` | Select modifiers and their meaning to consumers |
| `DELETE FROM t WHERE a`, `UPDATE t SET a=1 WHERE a` | Column references as predicates |
| ``SELECT `x`.a FROM t x``, `` CREATE DATABASE `db 1` `` | Quoted qualifier and schema shapes |
| `SELECT 1 FROM t LIMIT ?` | Parameter markers in prepared statements |
| `begin work` and `BEGIN WORK` | Keyword casing and equivalent semantics |
| `SET = 1`, `DELETE FROM t WHERE a=1,b=2` | Investigate acceptance before expanding any type |

## Reproduce the verification failures

- In a fresh checkout with no build or prior reports, run `npm run verify:mysql` first. At the starting revision, stop once the race is reproduced. [verify.mjs](bench/verify.mjs) can start refresh and propagation before the release exists. [difftests.mjs](bench/difftests.mjs) requires a candidate even for self-tests. Require it only where used and order real consumers after the build.
- After building, run `node bench/difftests.mjs --only update-join,collate,union-subquery,dml-subquery,windows-functions`. These depend on local `fallback-classes/classes.json` and, in some cases, batch 5–7 route reports. Current routing may differ from the historical targets. Keep the original SQL and routing assertions independently of local files.
- Pass a disposable module that throws on import via `--candidate` to `--only nested-lists`. It currently passes. Check static imports, instrumented copies and corpus guards under `VERIFY_CANDIDATE_BUILD`. Verify a real migrated failure propagates through the top-level command and its focused rerun.
- In a disposable copy, remove only the installed fixture manifest and repeat the [refresh test](difftest/reference-refresh.mts) with its DISTINCT mutation. The partial installation must block writes. Separately substitute the hybrid release for the staged `mysql.mjs` while leaving CommonJS intact. Preview and write must detect it. Check ESM bytes and matching source map at the point of use.

For a reviewed grammar change, run `npm run build:mysql:peggy` and `npm run reference:preview`. Review the complete ID and fixture diff with independent tests. Use `npm run reference:write -- --accept-changes` only for reviewed changes, then `npm run reference:verify -- --grammar`. Type-only edits should leave the reference untouched.

## Verification levels

At `07fa742`, `verify:mysql` still runs everything. Implement the split below. The timing goals are indicative on comparable hardware.

| Level | Proposed command | Coverage |
| --- | --- | --- |
| Edit | `npm run test:mysql:quick` | Freshness, cheap reference checks, focused regressions and representative guard cases. Aim for 1.5 s warm. |
| Standard | `npm run verify:mysql` | Build once, lint, strict types, Mocha, reference integrity, workload and fixture parity, guards, edge cases and focused regressions. Aim for 60 s. |
| Exhaustive | `npm run verify:mysql:exhaustive` | Standard once, both differential groups, complete generated guard audit, all variants, route reports, refresh and failure controls. Use for infrastructure changes and before merge. |

During edits use a focused rerun. Run exhaustive once at handoff this round. Report each level's actual coverage and elapsed time. Do not omit assertions to hit a timing goal.

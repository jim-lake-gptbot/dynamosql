# Reduce async overhead in writes

Implement all five items below in `apps/dynamosql`. Read the root and package `AGENTS.md` and `docs/GET_VALUE.md` first. Run commands from `apps/dynamosql`. Source paths below are relative to `src/lib`. Start from the current branch and record the starting SHA. The code references were checked at `30979f8`.

## What is already reused

`select_handler.ts` compiles projections and keys outside the row loop. Follow its `static`, `row`, and `async` dispatch. Leave that pipeline alone. `helpers/run_value.ts` calls `compileAsync` on every `evaluateCell` call. In `expression/value/get_value.ts`, that builds a new compile state and calls `compileNode` through `getValueAsync`. The subquery map holds resolved subquery values. It does not cache general evaluators.

Optimize two different cases. A literal in a VALUES list is usually visited once for evaluation. Avoid awaiting it. A WHERE predicate, SET expression or default can run thousands of times with one binding. Reuse the compiled evaluator and supply fresh row data.

## Measure before editing production code

In `test/bench/scenarios/insert.ts` add `batch_duplicate_update`. The existing duplicate benchmark issues separate statements. Use the existing seed and issue one 1,000-row statement against existing IDs 0 through 999. Vary the incoming values and update using both the old and incoming row, e.g. `val = val + VALUES(grp) + 1`. Use the case's `reset` hook to restore seed data outside timing after warmup and between rounds. Use this identical benchmark change for both revisions.

```sh
cases=insert/single_loop,insert/batch_100,insert/batch_1000,insert/on_duplicate_key_update,insert/batch_duplicate_update,insert/replace,update/full_table
npm run bench -- --scenario="$cases" --scale=small --rounds=5
```

Save the printed JSON path. Repeat after implementation on the same machine and Node version. Use `npm run bench:compare -- <before.json> <after.json>` with the actual paths. Check that all seven cases ran successfully with matching work. Compare median round wall time and spread, excluding seed time. Use just the affected cases for experiments. Treat await counts as code observations, never as measured speedups.

## 1. Evaluate synchronous INSERT cells inline

- In `insert_handler.ts`, cover SET and both VALUES paths, with and without column references. Keep INSERT SELECT on its existing path.
- Compile each supplied expression once at its current evaluation point. Read `compiled.value` for `static`, call a `row` function synchronously and await only an `async` function. Preserve `value ?? null`. Reuse the existing compiler and conversions. Calling `staticCell` and then recompiling on a miss doubles work.
- Remove the unconditional promise per synchronous row too. One option is to keep an outer async statement loop and do the dispatch inside it. If using a helper that can return a promise, make the helper synchronous on ordinary input and branch at its caller. An unconditional await of a plain value still yields.
- Preserve DEFAULT omission, left-to-right references to previously converted cells, strict/IGNORE behavior and error order. If an expression suspends, resume exactly once at that position. Never replay earlier assignments or parallelize cells.

## 2. Reuse repeated expressions within one binding

- In `helpers/duplicate_update.ts`, prepare the synthetic table and SET evaluators once per active duplicate-update loop. Use this in `engine/{memory,raw,mvcc}/insert.ts` where they call `evaluateDuplicateUpdate`. Leave raw native atomic updates alone. Bind after alias rewriting. Keep the same synthetic `from` identity, supply each current existing row and incoming `insertRow`, and retain `VALUES()` support. See `expression/value/func_values.ts`.
- In `helpers/column_default.ts`, reuse compiled defaults per filler. Only evaluate targeted defaults in order, with the current row. Preserve statement time. Avoid an unconditional await for synchronous fills in INSERT, UPDATE and `engine/memory/alter.ts`. The current no-filler ALTER path is already synchronous.
- In `update_handler.ts`, prepare SET items per target outside the matched-row loop. In `engine/mvcc/helpers/match_rows.ts`, reuse the WHERE evaluator over live versions. In `engine/mvcc/update.ts`, reuse SET evaluators while retaining the updated row after each assignment. Keep MVCC plans local to each planner attempt. Preserve existing fallback and retry behavior.
- Initialize lazily where eager preparation would change errors for unused defaults, no conflicts, zero matches or skipped rows. Preserve binding and evaluation errors at their current points. Only static results are reusable values. Evaluate volatile functions, variables, assignments and async operands at each original use. Never share mutable operand slots across concurrent executions, sessions or retries. No global cache or SQL-text cache.

## 3. Skip empty subquery work

In `insert_handler.ts` the prepass awaits `select_handler.ts::collectScalarSubqueries` for every SET or VALUES cell, even a number. Give known scalar leaves a synchronous exit at the caller. A narrow leaf check with the existing collector for all other inputs is sufficient. Check for subquery wrappers before assuming a missing `type` means a leaf. Avoid a second full tree walk. Preserve the prepass order, subquery identity, scalar cardinality errors, EXISTS, IN/NOT IN, nested expressions, lock ledger and cancellation. Keep other callers working.

## 4. Grant uncontended MEMORY insert locks synchronously

Run the same benchmark after steps 1–3 and save its JSON before this step. In `engine/memory/insert.ts` each successful insert, replace or duplicate update currently awaits `_lockRecord`, which awaits `lockRows`. These are alternative branches.

Add an internal single-key exclusive-lock path in `engine/memory/row_lock.ts`. Reuse the current table resolution, transaction checks, ownership tracking and grant logic. A conservative shortcut handles an absent lock state or an already covered X lock. Delegate other cases to the existing wait path, including upgrades and queued waiters. Return synchronously on success and await only actual pending work at the three call sites. Acquire before mutation. Preserve timeouts, deadlock victim rollback, interruption, release on transaction end and queue order. Leave multi-key, NOWAIT and SKIP LOCKED semantics intact. Do not batch or parallelize lock requests.

## 5. Preserve the async contract and verify

Keep `engine/index.ts` signatures, public promise rejection behavior, streaming, real I/O and cancellation intact. No public sync API. Check the synchronous path end to end for wrappers that still force a yield. Compare the intermediate and final runs using the same insert cases to isolate the lock change. Simplify or drop changes that add complexity without a repeatable benefit.

Add focused behavioral coverage where missing. Use real SQL and existing fixtures. Check mixed literal and async cells with a side effect before suspension, scalar subqueries and errors, prior-column references, dynamic defaults, repeated duplicate keys with different incoming values, zero matches and multi-row updates. Verify lock waits with two connections, release, rollback, timeout, deadlock and abort using existing suites. Never assert internal call counts or timing.

Iterate with narrow npm tests only. Choose the relevant subset of these patterns and check the log for selected tests.

```sh
npm test -- --grep 'insert_scalar_subquery|memory_insert_default|memory_default_expr|memory_alter_default|update_default|on_duplicate|mvcc_boot_duplicate_update'
npm test -- --grep 'Record locks on primary key|Row lock rule|Statement abort and timeout'
```

Run the full gate once at the end after all five items. Run `npm run ts:check && npm run lint`, then `npm test`. If a relevant test is slow-only, run that subset once at the end with `npm run test:slow -- --grep '<pattern>'`. Diagnose failures from the printed logs. After fixes rerun affected checks. Report unavailable services and unverified behavior explicitly.

Summarize each item, benchmark results, test results and any regressions or deferred work in the implementation PR. Keep generated reports out of git.

## Status 2026-12-30 (implemented in working tree on master at 3a87fc3b, uncommitted)

1. DONE — `run_value.ts` `evaluateCellValue`/`evaluateCompiled` sync static/row dispatch; `insert_handler.ts` SET + both VALUES paths compile once at the evaluation point and branch on `instanceof Promise`; INSERT SELECT untouched; DEFAULT omission, prior-column refs, strict/IGNORE, error order preserved.
2. DONE — `prepareDuplicateUpdate` per-loop plan used by `engine/{memory,raw,mvcc}/insert.ts` (raw native atomic paths untouched, `VALUES()` kept); column defaults compiled once per filler with sync fills in INSERT/UPDATE/`memory/alter.ts`; `update_handler.ts` SET items prepared per target outside the row loop; mvcc WHERE compiled once across live versions; mvcc `update.ts` SET plan per planner attempt with row carry-over retained. Lazy init everywhere eager compile would change error points; no global caches.
3. DONE — insert prepass `isScalarLeaf` gate; leaf set verified node-type-for-node-type against `collectScalarSubqueries` (wrappers, unary_expr, function, binary_expr only); prepass order, errors, EXISTS/IN, lock ledger unchanged.
4. DONE — `tryExclusiveRowLock` syncs absent-state and covered-X grants reusing existing table resolution/`_ended` check/grant/`onEnd` release; everything else (upgrades, queued waiters, NOWAIT/SKIP, multi-key, deadlock, timeout, abort) delegates to unchanged `lockRows`; the three `engine/memory/insert.ts` sites await only pending work.
5. DONE — tests added untracked: `test/insert/insert_async_cells.sql`, `test/insert/insert_subquery_pred.sql`, `test/memory/memory_write_paths.sql`, `test/mvcc_select/mvcc_boot_dup_batch.{sql,test.js}`. Final full gate on the complete tree: ts:check pass, lint pass, `npm test` 27,985 pass / 0 fail / 788 skip (log `/tmp/dynamosql-test-20261230-173012-124431.txt`), `test:slow` lock subset 18/18 (`/tmp/dynamosql-slow-20261230-165458-116759.txt`).

Benchmarks (`dynamosql-memory` small, rounds 5, median wall ms; before `/tmp/...-154947.json`, interim after 1–3 `/tmp/...-161555.json`, final `/tmp/...-165310.json`): batch_duplicate_update 46.1→14.1 (0.31), update/full_table 109.6→39.9 (0.36), batch_1000 0.84, replace 0.87, batch_100 0.90, single_loop/on_duplicate ≈1.0 (noise). Lock-only increment (interim→final): batch cases 0.78–0.89, rest neutral. update/full_table heap peak 17.6→~57 MB transient, retained ≈0.1.

FOUND WHILE TESTING AND FIXED (both pre-existing, not caused by items 1–5; shared-code fixes, engines untouched):
- `_multipleUpdate` in `update_handler.ts` evaluated every SET item against the pre-update row (`UPDATE t SET v = v + 1, s = CONCAT(s, ':', v)` → MySQL `a:2`, DynamoSQL `a:1`). Fixed: per-row carry of assigned values into later items, matching mvcc `singleUpdate`. Tests (red-first, then green) in `memory_write_paths.sql` and `test/update/update.sql` (raw path confirmed to flow through `_multipleUpdate`; fixtures re-synced).
- `prepareDuplicateUpdate` in `helpers/duplicate_update.ts` had the same gap for ODKU assignments (`INSERT ... ODKU v = v + 1, s = CONCAT(s, ':', v)` → MySQL `a:2`, DynamoSQL `a:1`), affecting all engines. Fixed with one carry-threaded evaluation routine (sync path stays promise-free; `VALUES()` still reads the incoming row). Tests (red-first on memory/mvcc/raw, then green) in `memory_write_paths.sql`, `mvcc_boot_dup_batch.sql`, `on_duplicate_key_raw.sql`.

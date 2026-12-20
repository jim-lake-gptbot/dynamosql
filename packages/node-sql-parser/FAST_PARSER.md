# MySQL verification runbook

Use Node 24 in `packages/node-sql-parser`. Run `npm ci` there on a fresh checkout. The [work order](BENCH_TODO.md) covers one cleanup round after `6fa1549`. Keep logs and temporary files under ignored `bench-results/`.

## Reproduce the gaps

Run `npm run test:mysql:quick` first to ensure a current release. Run these checks individually so the first failure cannot mask the second.

```sh
node --import tsx difftest/union-mixed.mts
node --import tsx difftest/api-parity.mts
```

Both fail at `6fa1549` even though `npm run verify:mysql` passes. Both compare with the old bundle via [build-candidate.mts](difftest/build-candidate.mts). Switching to the corrected reference fixes all 170 mixed UNION checks. API parity then expects an obsolete TRIM classification.

- For `(SELECT id FROM ua WHERE v IS NOT NULL ORDER BY id LIMIT 2) UNION SELECT id FROM ub ORDER BY id`, keep branch-local clauses local and the final order in the head's `_orderby`. The workload example is `memory/memory_union.sql#59`.
- Assert valid `TRIM(a)` and invalid `TRIM()` and `TRIM(a,b)` directly. Keep [independent expectations](difftest/corrections.mts) on both builds for precedence, incomplete CTAS, CHARACTER comments and nested queries. Nested wrappers omit both lists. Public `parse()` and the list APIs still expose metadata.
- If both parsers agree on questionable SQL, isolate the smallest case and document MySQL 8.4 behavior and SQL mode before changing expectations. Never derive expected output from the fast parser.

## Exercise refresh in isolation

Use a disposable copy with the installed reference and fixture manifest. Rename the local `last` in the UNION action in `pegjs/mysql.pegjs` and its uses to `lastOperand`. Confirm the rebuilt bundle hash changes while raw outcomes remain identical.

```sh
npm run build:mysql:peggy
npm run reference:preview
npm run reference:write
npm run reference:verify -- --grammar
```

At `6fa1549`, write refuses because the installed fixture manifest still names the previous bundle. Rebuilding that manifest against the installed bundle repeats the mismatch. The staged manifest already exists in memory in `stage()`. Save and validate it alongside the other artifacts.

After the fix, repeat the write with identical inputs and compare all four files byte for byte. In a separate test, introduce a controlled outcome change, verify preview identifies it, install it in isolation and confirm the next preview reports no changes. Corrupt a staged input and verify refusal leaves installed files intact. Keep these refresh exercises out of the quick loop.

## Daily workflow

| When | Command | Scope |
| --- | --- | --- |
| During edits | `npm run test:mysql:quick` | Rebuild when stale and run focused checks. The reference step only checks file hashes and bindings (`reference.mjs verify --quick`). Time warm runs separately. |
| Difftest scripts | `node bench/difftests.mjs --group a\|b\|refresh` or `--only name` | Two workers by default (`--jobs N`). Prints a rerun command per failure and writes timings to `bench-results/difftest-times.txt`. |
| On failure | Use the printed rerun command | Reuse the current build. Rebuild first if parser sources changed. |
| Before handoff | `npm run verify:mysql` | Build release and Peggy-only once. Record stage times, hashes, counts and failures. |

During migration, run both differential halves once or their consolidated equivalent. After integration, let final verification run those checks once. Avoid repeating full sweeps, grammar builds or timing runs. Ordinary checks must leave tracked expectations untouched.

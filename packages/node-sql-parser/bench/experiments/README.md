# bench/experiments — measured, reverted MySQL astify experiments

Proposed source changes that were implemented, made to type-check, gated on whole-corpus oracle
parity, and **timed** — then reverted because the measurement did not justify shipping them.
They live here rather than under `bench-results/` because that directory is git-ignored
(`packages/node-sql-parser/.gitignore`) and anything in it does not survive the working tree.

Like `bench/investigation/`, nothing in this directory is part of the frozen score. No bench or
difftest script enumerates it, and it affects no identity hash
(`sourceIdentity` in `bench/mysql.mjs:140` records untracked paths but hashes only tracked diffs).

Apply from the **repository root**:

```bash
git apply --check packages/node-sql-parser/bench/experiments/E2-discarded-metadata.patch   # verify only
git apply         packages/node-sql-parser/bench/experiments/E2-discarded-metadata.patch
```

From the package directory instead, pass `-p3` to strip the repo-root prefix
(`git apply -p3 bench/experiments/E2-discarded-metadata.patch`). Both were verified to apply either
way against `209211e` on `fast-parser`. Paths inside the patches are repo-root-relative
(`a/packages/node-sql-parser/src/...`), so plain `git checkout`/`git restore` of the touched files
reverts a applied patch cleanly.

## E2-discarded-metadata.patch — `select.ts`, `context.ts`

TODO.md §3.2. Measured **+0.29%** on the corpus (8 pairs, 3/8 control wins) — indistinguishable
from the ~0.4–0.5% per-build layout bias measured on the same instrument. Reverted.

- **N1** five per-parser arrays made lazy: `columnList`, `tableAliases`, `dmlSubqueryTables`
  (`context.ts`), `subqueryTables`, `chainFrom` (`select.ts`), as materializing getters over
  nullable backing fields, following the existing `_subqueryAliases` idiom. `truncateColumnList`
  early-returns on a null backing — sound because a never-materialized list can only have ever
  reported length 0.
- **N2** a shared `EMPTY_META_LIST` replaces the four `columnList: []` / `tableList: []` literals in
  the two AST-only tails (≈4 arrays × 15,133 AST-only SELECTs per pass). Safe only because nothing
  writes them: `selectAst` reads neither key, all nine `'columnList' in` sites are presence-only, and
  every consumer of `leadingDerivedTables` either tests nullness or takes `.slice()`. No
  `Object.freeze` (it can deopt hot paths).
- **N3** `parseItem(p, head = false)` replaces the per-column `{ head: … }` options bag — the
  highest-frequency allocation in the SELECT route. `ColumnItemOpts` is deleted.
- **N4 (partial)** the `{ item, dual }` wrapper from `gListHead` is gone; consumers test `isDual(head)`.
- **N6** `operandTables.set(expr, p.collectMeta ? collectTables(…) : EMPTY_META_LIST)`.

**Two findings from this work are worth more than the patch:**

1. **`engineSave` cannot become a shared scratch object** — saves provably *nest*. `gLeadingNested`
   saves, then calls `gGroupNested`, which saves again and recurses into itself; count-group loops
   restore inside an enclosing save; the derived-fold save is restored after a body parse that
   backtracks internally. All ten fields are read by `engineRestore`, so field reduction is empty too.
   Do not re-propose this.
2. **The combination `collectMeta === false` ∧ `buildTableList === false` never occurs.**
   `collectMeta=false` happens only in `parseSelectAstOnly` (where `buildTableList` stays `true`), and
   `buildTableList=false` only on routes that keep `collectMeta=true` and *do* read the content (they
   test `.length > 0` for declines). Any gate written for both flags being off is dead code.

Note: two originally-scoped items were dropped **before** implementation because the corpus never
executes them — `WITH`-led statements: **0**, index-hint clauses: **0**, locking-read clauses: **43**
of 28,142. Check corpus frequency before spending an experiment on a code path.

## E3-expression-redundancy.patch — `expressions.ts`, `scanner.ts`

TODO.md §3.3. Measured **+1.22%** alone (8 pairs, 2/8) but **+2.01%/−0.46% relative to E1** when
combined — i.e. it did not stack on the kept change, and E1 alone is both faster and more
reproducible. Reverted on parsimony, not on correctness; all six items passed review.

1. Replace `stream.textAt(i).startsWith('0x'|'0b')` with source byte tests. `textAt` is **not**
   memoized, so the old form allocated up to two whole literal strings to inspect two bytes. Note
   `textAt` returns the **raw** span, so the old test was lowercase-only — the byte tests reproduce
   that rather than "fixing" it into a behaviour change.
2. Replace `upperAt(i).toLowerCase()` for a typed-literal `type` with a code→string table. For any
   non-`C_WORD` code `upperAt` returns `CODE_UPPER[code]` verbatim (`tokens.ts:270-282`), so the table
   is character-identical; unmapped ordinals fall back to the old expression.
3. Replace `DIGIT_SPLIT_KEYWORDS.has(input.slice(pos, splitAt).toUpperCase())` with allocation-free
   length-bucketed character compares. The span charset is `[A-Za-z_]`, so `c === ref || c - 32 === ref`
   is provably equivalent to a `toUpperCase()` comparison (uppercase−32 lands in 33–58; `_`−32 is `?`).
   The set has **34** spellings, not 35.
4. Hoist the 4–6 repeated `p.peekCode(1)` reads for a `C_NOT` head into one gated read, preserving the
   documented short-circuit order BETWEEN → IN → LIKE → REGEXP/RLIKE.
5. Read the stop code once in `parseColumnRef` instead of three times (the loop has exactly one
   `break`, so the value is always assigned before use).
6. Drop the duplicated `SOUNDS` re-test in the level-4 body. Justified because `C_WORD` is code 2, is
   not a `COMPARISON_CODES` member and is never assigned in `BIN_LEVEL`, so `level === 4` with a
   `C_WORD` head is reachable **only** through the loop-top test that already required
   `upperAt === 'SOUNDS' && peekCode(1) === C_LIKE`.

## Re-measuring before you trust any of these

This box has a systematic per-build layout bias that does **not** average out with more repetitions,
and the repo's `bench/insert-values.mjs` has a same-file floor of 0.946–1.146. Neither can resolve a
1% effect. Use a symmetric harness (both arms plain paths, fresh child process per measurement, order
swapped each pair, fixed long batches, ≥8 pairs) **plus** a same-file floor arm and an inert-reorder
null arm, and treat anything below ~1% or directionally inconsistent as noise. `oracleZeroDifferences`
from `npm run verify:mysql:exhaustive` is the correctness gate.

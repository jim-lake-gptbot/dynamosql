# Implement and prove the 10× MySQL parser

Start with a token-based MySQL parser that can return a complete, correct parse without entering Peggy. Keep the existing MySQL grammar as the fallback for an entire call. Build the expression parser first. SELECT, INSERT and CREATE TABLE AS SELECT can then share its implementation. The deliverable is a production parser built through the normal package build, plus a passing comparison against the original release bundle.

## 1. Protect the denominator

- [ ] Run from `packages/node-sql-parser`. Use this checkout as the **benchmark driver**. Before building anything, run the checks below. Keep the baseline bundle, oracle, metadata, historical timing and untracked bench files here. The timing driver always uses its own checkout's `build/mysql.mjs` as baseline. Rebuilding in place can silently turn a comparison into candidate versus candidate.

  ```sh
  node bench/manifest.mjs verify
  sha256sum build/mysql.mjs bench-results/oracle-baseline.jsonl package-lock.json
  ```

  | Identity | Expected SHA-256 |
  | --- | --- |
  | Manifest | `bd3d81f3f1c316db3a54b7801eba2d86a441fc5e25c0b7af4538e077e5cc7e53` |
  | MySQL ESM baseline | `10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729` |
  | Original oracle | `5caa22d28b478c7c3c1d75aa3431798eb76de38bedd76bd8179bac7d9cbb37b6` |
  | Package lock | `5f889a5398128e3e587196ee95db05b1b9b79376e331a38202f12440cca85795` |

- [ ] Make a separate candidate checkout of the monorepo from the recorded revision `8764fcb`, including the current package changes needed to reproduce the starting tree. A bare worktree omits the dirty package changes and untracked files. Install the parser package's locked dependencies there. Set `CAND` to the absolute path to its `packages/node-sql-parser` directory. Run `(cd "$CAND" && npm run build)` before making parser changes. Check the rebuilt ESM hash against the table and run the full oracle comparison below. Investigate a hash mismatch and record its cause before attributing a gain to a source edit. Keep using the frozen bundle as the denominator. Recover missing baseline artifacts from the original build and check their identities. Never regenerate the baseline from a candidate.
- [ ] Preserve the caller in `apps/dynamosql/src/query.ts` and the timing loop in `bench/mysql.mjs`. One reused parser on one Node thread, fresh options per call, raw `astify` followed by the caller's list normalization. Score all 25,610 occurrences in manifest order, including the 7 rejections. Keep the fixture loader, rewrites and duplicates. Production code must parse new text, with no fixture IDs, SQL fingerprints, precomputed ASTs, result caches or reuse of tokenizations across calls.

## 2. Spend the time budget on the right grammar

The frozen pass took 6,104.1 ms. At that speed the entire candidate gets **610.4 ms/pass or 23.8 µs/call**, including routing, AST construction, fallback and errors. A later baseline session took 5,397.1 ms, which would give only 539.7 ms. Use the same-session paired baseline for acceptance. The measured 1.19× probes and optimistic 1.51× combined projection leave several seconds to remove. Peggy executed 44.9 million rule entries per pass and revisited a rule at the same offset on 63.9% of entries. Bypass that work on successful calls. Leave p1–p4 off the critical path.

The table ranks disjoint groups by estimated **baseline time**. To reproduce it, join the three `bench-results/investigation/2/raw/ids-{0,1,2}.json` per-ID sets to decoded `bench-results/oracle-baseline.jsonl` by representative ID. Take the median of the three `meanNsPerCall` values, multiply by `occurrences` once, then sum by top-level AST. The estimates sum to 5,563.4 ms. Per-ID clocks bias short inputs. Use these shares to choose work and measure the real mixed pass to settle the score.

| Group | Calls | Estimated share |
| --- | ---: | ---: |
| SELECT without FROM | 8,874 | 28.63% |
| SELECT with FROM | 5,280 | 28.42% |
| CREATE TABLE with `query_expr` | 1,363 | 13.80% |
| INSERT | 2,161 | 12.34% |
| Other CREATE TABLE | 1,185 | 4.05% |
| DROP | 2,538 | 3.13% |
| SHOW | 1,412 | 2.36% |
| UPDATE and DELETE | 929 | 3.41% |
| SELECT with top-level `_next` or `with` (excluded from first two rows) | 171 | 1.07% |
| Remaining statements and rejections | 1,697 | 2.78% |

**Measure the fallback budget after every slice.** In a diagnostic build, record one outcome per occurrence (handled, early fallback or late fallback), the first unsupported production and its offset. Join it to the weights above. For a better estimate, replay the exact handled and fallback subsets, preserving duplicates, in warmed uninstrumented batches. Measure the baseline on both subsets and the candidate on each. Include failed fast attempts in the candidate fallback batch. Keep counters and per-call timers out of the release build.

Let `B` be baseline ms/pass, `r` the fraction of **baseline elapsed time** left on Peggy and `s` the measured speedup on handled work. With free routing on misses, the projected candidate fraction is `r + (1-r)/s`. Add measured miss overhead divided by `B` if using original Peggy cost for misses. At 20× on handled work only 5.26% of baseline time can fall back. At 30× the allowance is 6.90%. Even perfect coverage of the first four rows leaves roughly 17% on Peggy, already over budget. Track actual mixed-pass ms, fallback ms and gap to `B/10` alongside the model.

## 3. Build one correct vertical slice

1. **Install the MySQL entry point.** Wrap the MySQL grammar's `parse(input, parseOptions)`. Wire the same wrapper into `src/parser.all.js` and the MySQL virtual module made by `parserVariant` in `rollup.config.js`. The single-dialect bundle bypasses the real `parser.all.js`. Keep `src/parser.js` semantics for option setup, database selection, trimming and `astify` unwrapping. Return the full grammar result that also serves `parse`, `tableList` and `columnList`. Start with an always-fallback wrapper and run the oracle. Exercise both the source test entry and the built MySQL package.
2. **Make fallback exact.** Give each attempt private state and an explicit unsupported sentinel, distinct from valid empty/null results. Delegate the original input received by the wrapper and the original parse options to the existing grammar once on any unrecognized token, unsupported option, ambiguity, failed syntax check or unconsumed suffix. Only return a fast success after consuming the whole supported statement and reaching EOF. Let Peggy produce original syntax and semantic errors. A success on an invalid query is a correctness bug. Avoid catching arbitrary implementation exceptions as unsupported. Initially route batches, unusual separators, location-enabled and other non-default grammar options directly to Peggy.
3. **Implement a small scanner and grammar together.** Use a per-call cursor over JS string offsets, bounded lookahead, token kind and source spans. Scan trivia once as the cursor advances. Follow `pegjs/common/comment.pegjs`, the literal and symbol fragments, and MySQL-specific identifier and keyword rules. Preserve spelling, whitespace-sensitive boundaries and quoted content. Handle longer operators before prefixes. On lexical forms outside the implemented subset, fall back. Keep mutable tokens, ASTs, sets and aliases local to the call.
4. **Parse a real projection.** Implement the SELECT projection list, aliases, literals, parentheses, identifiers and ordinary function calls, then the expression operators required for this slice. Use recursive descent with explicit precedence levels or Pratt binding powers taken from `pegjs/mysql.pegjs` (`or_expr` through `primary`). Port the relevant semantic actions and key insertion order. A concrete first case is `SELECT ABS(5) AS result` from `expression/function_abs.sql`. Exercise new literals, identifiers, nested calls, malformed calls and trailing junk. Include a complex case with CAST or arithmetic before extrapolating.
5. **Prove the slice before expanding it.** In diagnostic mode require positive handled counts and baseline-equal full parse results for its examples. Force fallback on an unsupported suffix and verify the original error. Batch the *same* covered inputs on each parser, including short and complex inputs. Aim initially for 20× on covered work to leave room for misses. If covered work takes at least a tenth of its original time, check where it went before writing more grammar. Profile cursor allocation, substring/case conversion, backtracking, metadata and inadvertent Peggy entry. Reassess on the measured mix as coverage grows.

## 4. Expand by recoverable milliseconds

Complete one independently measurable slice at a time. Rebuild, run section 5, and use the largest measured remaining costs to adjust this order.

- [ ] **SELECT expressions and tables.** Add column refs, qualified names, aggregates and ordinary versus special functions, CAST/CASE, predicates, projection aliases, FROM/WHERE and the costly join, derived-table, ordering, grouping and limit forms shown by misses. Mirror context-specific expression rules, associativity, reserved words, numeric precision and NULL handling. Nested queries can return wrappers carrying their own ordered `tableList` and `columnList`. Follow `createList`, `refreshColumnList` and `columnListTableAlias` in the initializer fragments. Some actions delete metadata while others preserve it.
- [ ] **Reuse the parser in CTAS and DML.** Implement the hot CREATE [TEMPORARY] TABLE … AS SELECT forms and INSERT column/value lists and query forms using the same cursor, expression parser and alias state as required by the actions. Try the CASE/CAST projections in `ctas_types/control_cast_functions.sql`. Compare outer and nested metadata. One shortcut in p4 changed 1,096 corpus outputs. Continue with CREATE TABLE definitions/options and DROP/SHOW variants, then UPDATE/DELETE and remaining high-cost forms. Let measured misses decide when to add CTEs, set operations, DDL variants or special-function syntax.
- [ ] **Reconcile cost after each slice.** Record release build hash, handled calls, handled baseline-time share, fast and fallback batch ms, late fallback cost, full paired timings and oracle/semantic diff counts. Retain the first differing SQL, field path or error field for diagnosis. If fallback alone exhausts `B/10`, expand the most expensive unsupported production shared across statements. If late misses dominate, recognize unsupported constructs earlier without accepting a prefix. If covered paths dominate, profile the candidate in warmed passes, taking care that the existing task 5 loader pins the original build hash.
- [ ] **Escalate when measurements justify it.** If hand-porting many variations of the same ordered choices stalls coverage, use `scripts/grammar.js` to render the MySQL grammar and prototype a MySQL-specific generator on one costly remaining rule family. Generate token lookahead for disjoint alternatives and module-level routines with explicit per-call state. Preserve rule priority, semantic predicates, action side effects and source spans. Route ambiguous cases back to the original parser at the statement boundary. Compare that slice against both the handwritten version and frozen baseline, including AST construction and bridge costs. Adopt the approach that closes the measured gap. Optimizing Peggy's fallback is worthwhile only when its measured recoverable milliseconds can close that gap.

## 5. Run these gates on each implementation milestone

Build and run the tests from the candidate package. `npm run build` includes lint. `test:only` exercises the source grammar hook, and the MySQL type tests load the built CommonJS bundle. The benchmark exercises the built ESM bundle.

```sh
(cd "$CAND" && npm run build && npm run test:only && npm run test:types:mysql)
```

Run the following from the **frozen driver** with `CAND` set as above. Use a new results directory per build/run and record the candidate source revision, dirty diff including new source files, lockfile hash, build command and bundle hash. The driver's `source` section describes its own checkout.

```sh
BUILD="$CAND/build/mysql.mjs"
RUN=$(mktemp -d "$PWD/bench-results/candidate-XXXXXXXX")
sha256sum "$BUILD"
node bench/mysql.mjs --compare --candidate-build "$BUILD" --candidate-out "$RUN/oracle.jsonl" > "$RUN/compare.json"
node bench/investigation/task15-semantics.mjs --build "$BUILD" --out "$RUN/semantics.json"
node -e 'const {counts:c}=require(process.argv[1]); if(c.identical!==115990 || c.variants!==115990) process.exit(1)' "$RUN/semantics.json"
```

- [ ] Require zero differing IDs, 25,603 successes and seven rejections. Task 15 checks `name`, `message`, `location`, `found` and ordered `expected` including duplicates. Its exit status alone does not enforce equality. The original oracle missed 44,626 variant differences in p3.
- [ ] Run the edge fixtures on **both bundles**. From the driver, use `node bench/mysql.mjs --worker --manifest-identity "$ID" --edge-cases` for the baseline and add `--build "$BUILD"` for the candidate, with `ID` set to the manifest SHA above. Compare `cases[].outcome` by ID, require `expectMismatches` and `reusedVsFreshDiffering` both zero and `sharedState.passed` true. The top-level `--edge-cases` command loads the driver's own build.
- [ ] Add a deterministic differential check around **every newly handled production**. Generate unseen valid combinations and near misses (changed names and literal lengths, casing, escapes, comments, keyword prefixes, missing delimiters, extra tokens, operator precedence, multiline errors). Run both parsers on the identical strings. Compare `parse` wrappers as well as raw `astify` results using the oracle encoder, including ordered keys, array properties and missing versus undefined. Exercise `tableList`, `columnList`, trim/location options, success → failure → success, and mutation of a returned nested object followed by another parse. Minimize any mismatch into a regression case. Tighten the affected rule or send the ambiguous form to Peggy and remeasure coverage.
- [ ] Time each material increment uninstrumented on an otherwise quiet machine, alternating five fresh worker pairs. Use the same warm-up and batch settings on both sides. If a sample is below 500 ms, increase `--passes-per-sample` for the entire comparison. If warm-up still drifts, extend `--warmup-passes` for both. Never time while running tests, profiling or building.

  ```sh
  node bench/mysql.mjs --candidate-build "$BUILD" --pairs 5 --out "$RUN/timing.json"
  ```

## Done

Require `target.met === true` in the timing JSON, both recorded build identities verified, and all correctness gates above green. A zero exit from the timing command alone only establishes oracle equality. Publish the ratio of the two medians of process medians, ms/pass, calls/s, MiB/s, all paired ratios, ranges, warm-up drift, environment, hash identities and result paths. Repeat a borderline run when variation could change the conclusion. Keep the original 6,104.1 ms reference visible. The historical self-run ratios ranged from 0.877 to 1.130.

```sh
node -e 'const t=require(process.argv[1]); if (t.selfRun || !t.target.met || t.build.baseline.sha256!==process.argv[2] || t.build.candidate.sha256!==process.argv[3]) process.exit(1)' \
  "$RUN/timing.json" 10816231fb57a3bcbe4b72d8c16e67dd63ff5b9691cb866e6024dd0fdcc94729 "$(sha256sum "$BUILD" | cut -d' ' -f1)"
```

The implementation is complete when the normal MySQL package entry point delivers that result on the entire frozen corpus. A subset speedup, model projection or loop that only counts a stub AST is diagnostic evidence. If a milestone misses, record the gap in ms/pass and use the section 4 decision rules for the next change.

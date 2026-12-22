# Merge master into fast-parser

Bring the current `jim-lake/dynamosql:master` into `fast-parser` once. Preserve the fast path, Peggy fallback, existing regressions and master's DDL behavior. Leave a verified, staged merge for the maintainer. The later squash PR into `master` is separate.

## Start from the repository root

The parser's `AGENTS.md` normally forbids starting merges and running app checks. Use this task prompt to grant the two exceptions explicitly when assigning the work.

> Follow packages/node-sql-parser/MERGE.md. I authorize the uncommitted merge of upstream master into fast-parser, staging the resolutions and running the DynamoSQL consumer checks in this file. Leave the merge open. Do not commit or push.

If the maintainer already started the merge, inspect `HEAD` and `MERGE_HEAD` and resume the matching merge in place. Never start a second merge. Preserve unrelated work. For a fresh merge, require a clean `fast-parser` checkout and verify the remote points to `jim-lake/dynamosql` (use `upstream` below if `origin` is a fork).

```bash
git status --short --branch
git remote -v
git fetch origin
fast=$(git rev-parse HEAD)
incoming=$(git rev-parse origin/master)
base=$(git merge-base "$fast" "$incoming")
git rev-list --left-right --count "$fast...$incoming"
git diff --name-status "$base" "$incoming" -- packages/node-sql-parser
git merge-base --is-ancestor origin/fast-parser "$fast"
```

Proceed only if the ancestry check succeeds. If master is already integrated, skip the merge and use the incoming SHA in place of `MERGE_HEAD` for comparisons.

```bash
git merge --no-ff --no-commit "$incoming"
```

A conflict exit is expected. Verify `MERGE_HEAD` equals the intended master SHA. No rebase, squash, blanket side selection, reset or stash cleanup.

```bash
git diff --name-only --diff-filter=U
git ls-files -u
```

In this direction stage 2 is **fast-parser**, stage 3 is **master**, stage 1 is the base. Inspect whole functions with `git show :2:packages/node-sql-parser/src/create.js` and its stage 3 equivalent before staging. Compare both parent diffs even for clean merges. Keep unrelated master changes intact.

The preview used `74bfe0d` and `00b91e0` with base `8764fcb`. Seven of eight overlapping files conflicted. Use the live diff if either tip moved. All paths below are relative to `packages/node-sql-parser` until the final checks.

## Resolve the source and fixtures

1. **`pegjs/mysql.pegjs`** — In both `ALTER_COLUMN_DEFAULT` alternatives use `KW_ALTER __ (KW_COLUMN_WORD __)? c:column_ref`. Keep the word boundary so `column1` stays intact. Both spellings emit `keyword: 'column'`. Keep visibility separate. Preserve master's `STATS_PERSISTENT`, `STATS_AUTO_RECALC` and `PACK_KEYS` with optional equals and lowercase string values `'default' | '0' | '1'`. Keep fast-parser's case-insensitive `CHECKSUM` and `DELAY_KEY_WRITE` with optional equals and `boolean_table_option_value`. Keep the two value domains distinct.
2. **`src/alter.js`** — Keep both `STATS_OPTION_RESOURCES` and `alterColumnVisibilityToSQL`. Check list versus single-column ADD, SET/DROP DEFAULT, visibility, ORDER BY directions, FORCE and ENABLE/DISABLE KEYS. Preserve master's partition serializers and validation suffixes.
3. **`src/create.js`** — Resolve the entire `createIndexToSQL` function. The preview duplicated `const { database }` and `const usingSQL` outside the markers. Keep one of each and one placement decision. Follow the index contract below. Preserve all non-MySQL output.
4. **`test/types/mysql/{alter,create}.sql`** — Take the union of both appended blocks. Compare complete statements against both parents, preserve terminators (`;` plus newline) and remove only exact duplicate additions. Check the clean merge of `all-sql-test.spec.ts` runs `alter-column-keyword-prefix.sql`, `alter-partition-ops.sql`, `alter.sql` and `create.sql` with their guards. Retain both parents' property and rejection tests.
5. **`types/mysql.d.ts` and `test/types/mysql/types.guard.ts`** — Follow the type checks below. Regenerate the latter entirely.

Review the cleanly combined partition rules too. Keep master's ADD PARTITION names and bounds, MAXVALUE and tuple nesting, RANGE/LIST with and without COLUMNS, LINEAR HASH/KEY, COALESCE, maintenance, TABLESPACE and EXCHANGE validation. Check `columns_keyword`, omitted versus empty definition lists, counts, suffixes and validation against the incoming specs. Preserve syntax acceptance when MySQL reports a later semantic error.

## Reconcile CREATE INDEX across both parsers

This is the main conflict outside the markers. Master's `create_index_stmt` promotes a trailing USING. Fast-parser's `src/mysql-fast/create-db-index.ts` currently leaves it in `index_options`. Fix `parseCreateIndex` so both produce the following result for standalone CREATE [UNIQUE] INDEX.

| Input | `index_using` | `index_options` |
| --- | --- | --- |
| No USING | `null` | Other options in order or `null` |
| Only before ON | Leading USING node | Remaining options or `null` |
| Only after columns | First trailing USING node | Remove just that node, preserve order, use `null` if empty |
| Both positions | Leading USING node | Keep trailing USING and other options in order |

Keep `{ keyword: 'using', type: 'btree' | 'hash' }`. Retain FULLTEXT/SPATIAL rejection and existing inline index and ALTER ADD INDEX behavior. Unsupported fast forms may fall back to Peggy. Do not divert existing fast hits to hide a mismatch.

Both single-USING inputs now have identical ASTs. Use master's canonical MySQL output after the column list. Update the three before-ON output expectations and test title in `roundtrip-regressions.spec.ts` accordingly. Keep their original inputs, exact SQL assertions, deep reparse equality and stable second serialization. Keep `index-using-and-stats-persistent.spec.ts` and master's updated `index-option-variants.spec.ts`. Test both positions together with different methods, and test a trailing USING followed by KEY_BLOCK_SIZE. Preserve precedence, option order and multiplicity on reparse. Never mutate the AST or store input spelling in a new field.

## Prove the declarations match runtime values

- Keep one union entry per distinct shape. Include `AlterAddColumnList`, `AlterKeysSwitch`, `AlterOrderBy` and `AlterForce` exactly once. Keep `AlterSetColumnDefault` and `AlterDropColumnDefault` as the canonical shapes. Alias `AlterSetDefault` to `AlterSetColumnDefault` and `AlterDropDefault` to `AlterDropColumnDefault` so both parents’ imports still resolve. Check SET requires an expression and DROP omits the field.
- Check CREATE option `value` versus ALTER's resource-named field, `symbol` with and without equals, partition discriminants, and index nullability. Preserve literal types, narrow unions and existing metadata and nested query contracts. No casts to conceal mismatches, broad catch-all fields, weakened guards or disabled checks.
- Add focused positive assignments, narrowing checks and negative `@ts-expect-error` cases in `test/types/mysql/strict-types.check.ts`. Cover both exported names, missing SET default, invalid option values, invalid USING method and malformed partition variants. The strict tsconfig has an explicit files list. Running specs through tsx alone does not type-check them.
- For each changed shape assert the actual field values and optional key presence, guard acceptance and rejection of a malformed counterpart. Compare release and Peggy-only `astify()` and complete `parse()` results including table and column metadata. Check successful SQL round trips and matching rejections. Add only missing merge regressions. Verify new SQL against local MySQL 8.4 in a scratch database per package guidance.

## Build and validate

Use Node 24 and the package lockfile. Run `cd packages/node-sql-parser` from the repository root in Bash. Install with `npm ci` if dependencies are missing or stale. Stop on failures, correct the source and rerun affected checks.

```bash
unset NODE_SQL_PARSER_BUILD
npm run generate:guards:mysql
npm run test:types:mysql:strict
npm run typecheck:src
if grep -nE '\b(any|unknown)\b' types/mysql.d.ts; then echo 'Fix loose AST types'; false; fi
```

The grep should print nothing. Never hand-edit the guard file. Stage the regenerated guard after the declarations are final. Rebuild both bundles after any parser or serializer change.

```bash
npx rollup -c
npm run build:mysql:peggy
specs=(test/types/mysql/{all-sql-test,alter-*,create-*,fast-create-*,index-*,pack-keys,partition-by-columns,stats-auto-recalc,ddl-rejects,roundtrip-regressions}.spec.ts)
node --import tsx --test "${specs[@]}"
NODE_SQL_PARSER_BUILD=../../../bench-results/peggy-build/mysql.js \
  node --import tsx --test "${specs[@]}"
npm run reference:preview
```

Review every changed workload outcome, fixture and grammar difference against the two parents **before** replacing the reference. Investigate unexplained changes, missing fixtures or unrelated regressions. Never approve a baseline solely because both builds agree. Preview uses the freshly built Peggy bundle. If the reference needs refreshing, use `npm run reference:write`, adding ` -- --accept-changes` only for reviewed fixture or outcome changes. Respect hard failures. Review `bench/fixture-manifest.json` and `bench/reference/{mysql.mjs,oracle.jsonl.gz,identity.json}` together.

```bash
npm run verify:mysql
```

Require all standard stages to pass, including lint, source and strict type checks, regenerated guards, Mocha, MySQL specs, reference verification, workload comparison, differential tests and guard audit. Check the logs under `bench-results/verify-*`. Recheck the final guard diff after verification. Keep build outputs and logs out of Git.

## Finish at the repository root

For the authorized consumer checks, confirm the installed local parser resolves to the rebuilt package. Run `npm run ts:check --workspace=apps/dynamosql` and `npm test` from the root with the normal test environment. Report any unavailable prerequisites separately. Keep unrelated app changes out of the resolutions.

Stage only reviewed parser changes, including the regenerated guard, tests and reference files, by explicit path. Git already staged clean changes from master. Check both sides of the staged result.

```bash
git ls-files -u
git diff --cached --check
git diff --cached --stat HEAD -- packages/node-sql-parser
git diff --cached --stat MERGE_HEAD -- packages/node-sql-parser
git diff --cached --name-status MERGE_HEAD -- . ':(exclude)packages/node-sql-parser/**'
git diff --name-only
git status --short
```

Require zero unmerged paths, no leftover conflict markers, no unexpected differences outside the parser versus master and no unstaged fixes. Report both SHAs, the index behavior change, resolved files, reference deltas, commands and results, and any failures or skipped checks. Leave the merge staged and uncommitted. The maintainer completes it on `fast-parser`.

# Pre-merge build and correctness runbook

Run in `packages/node-sql-parser/` with Node 24 and the package lockfile. Use only package sources, tests, builds and SQL inputs. Keep scratch outputs under ignored `bench-results/`. Follow the [work order](BENCH_TODO.md) and record evidence in the [checklist](BENCH_TODO_STATUS.md).

## Focused development

1. Start from clean generated outputs. Save the original MySQL release and Peggy-only builds before editing. Keep the original fixture IDs, SQL and order. The stored Peggy bundle predates the current grammar.
2. Rebuild with `npm run build:mysql` and `npm run build:mysql:peggy` after grammar changes. Add runtime tests through the existing package test runner. Exercise both public APIs on each build. Use `npm run test:mysql:quick` during edits.
3. Add a package-local, rerunnable check for the [hint examples](BENCH_TODO_STATUS.md#hint-regressions), generated placements and round trips. Test untouched SQL alongside the hinted forms. Include quoted delimiters, escaped text, mixed whitespace, semicolons, error recovery and reuse of one parser after a failure. Verify errors still point to the original SQL. Keep assertion failures, crashes and invalid return shapes distinct from syntax errors.

## Release build

Use a clean copy of the candidate package without old builds or ignored reports. Install from the lockfile. Run the normal build, including all dialect bundles. Do not substitute the MySQL-only build for it.

```sh
npm ci
mkdir -p bench-results
npm run build
npm run build:mysql:peggy
npm run test:only
npm run test:mysql:quick
node bench/peggy-vs-release.mjs --only fixtures,edge --release build/mysql.mjs --peggy bench-results/peggy-build/mysql.mjs
npm pack --json --pack-destination bench-results > bench-results/pack.json
```

- Install the actual tarball into a temporary project under `bench-results/`. Resolve `node-sql-parser` and `node-sql-parser/build/mysql` with require and import, then load `node-sql-parser/umd` and `node-sql-parser/umd/mysql`. Assert that resolved files come from the installed package. Check the browser global in a clean context. Confirm all declared runtime exports exist and no test, scratch or Peggy-only files leak into the tarball.
- Use `(await buildFixtureManifest()).inputs` from [fixture-manifest.mjs](bench/fixture-manifest.mjs) for exact local SQL. For every entry point compare `astify` and the full `parse` result with fresh Peggy over every fixture. Check both APIs agree on the AST. Include ordered top-level lists, nested ASTs, locations on targeted cases and termination behavior. Check representative hints and rejection cases on the packed builds too.
- For accepted SQL run `sqlify` on a copy and reparse. Account for throws, missing output, rejections and semantic differences separately. Check clause structure and names even when reparsing succeeds. Never drop rows, suppress errors or rewrite snapshots to make the report green.

## Frozen workload

The [identity](bench/manifest.identity.json) pins 25,610 ordered calls, 23,198 distinct SQL strings and 1,532,878 UTF-8 bytes after rewrites. The tracked oracle contains expected results and lacks the SQL inputs. The 3,692 fixtures and 10 edge cases are separate populations. Never regenerate input SQL from ASTs.

1. Use an exact package-local copy of the original SQL fixtures. Point [corpus.mjs](bench/corpus.mjs) and the workload checks at that copy explicitly. The current default traverses outside this package. Verify the [manifest](bench/manifest.mjs) identity before running any workload command. Preserve rewrite rules, duplicates, IDs and input bytes. If the source inputs are unavailable or drifted, complete all independent checks and report corpus verification as blocked.
2. Once the local source is verified, run `node bench/peggy-vs-release.mjs --only workload,variants,fixtures,edge,parse --release build/mysql.mjs --peggy bench-results/peggy-build/mysql.mjs` once. This includes 115,990 workload variants and full parse comparisons on both corpora. Replay the workload through the packaged root and MySQL entry points too. Check raw outcomes, error names, messages and locations. Exercise the new syntax with generated mutations and truncations. No timing or guard audits.
3. Review current outcomes against the saved control and the committed oracle by ID. For changed behavior record minimal SQL, the differing AST path or error and independent MySQL evidence. Shared errors in both builds need tests. Avoid editing unrelated inputs or weakening comparisons.
4. After all differences are explained, use `npm run reference:preview`. Review the complete diff before `npm run reference:write`. Add `-- --accept-changes` only for reviewed semantic changes. Run `npm run reference:verify -- --grammar` and confirm a repeat preview is clean. Never refresh against a partial corpus or the hybrid build.

Report what passed, deliberate behavior changes and unresolved issues. A successful build alone does not establish readiness.

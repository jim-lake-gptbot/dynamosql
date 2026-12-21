# Pre-merge build and corpus type checks

Run in `packages/node-sql-parser/` with Node 24 and the package lockfile. Use only package sources, tests, builds and SQL inputs. Keep scratch outputs under ignored `bench-results/`. Follow the [work order](BENCH_TODO.md) and record evidence in the [checklist](BENCH_TODO_STATUS.md).

## Focused development

1. Start from clean generated outputs. Use independent assertions for syntax, hint ownership and serialization. Keep them separate from the corpus type check.
2. Rebuild with `npm run build:mysql` and `npm run build:mysql:peggy` after grammar changes. Add runtime tests through the existing package test runner. Exercise both public APIs on each build. During edits run the affected tests.
3. Add a package-local, rerunnable check for the [hint examples](BENCH_TODO_STATUS.md#hint-regressions), generated placements and round trips. Test untouched SQL alongside the hinted forms. Include quoted delimiters, escaped text, mixed whitespace, semicolons, error recovery and reuse of one parser after a failure. Verify errors still point to the original SQL. Keep assertion failures, crashes and invalid return shapes distinct from syntax errors.

## Hint overhead check

Keep this short and package-local. Before editing, save the production MySQL build under `bench-results/`. Build the same target again immediately after the hint change, before unrelated fixes. Use the same Node version, flags and machine.

1. **Prove native handling first.** In a separate process set `MYSQL_FAST_ONLY_TRAP=1` on the production build with default MySQL options. For each [generated pair](BENCH_TODO_STATUS.md#hint-regressions) run the plain query first, then the hinted version, separately for `astify()` and `parse()`. Record only `FastOnlyTrap` as fallback. For every fast control require a fast hinted result with the intended AST and owner. Compare by fixture ID, never aggregate counts alone. Check candidate controls against the starting build so newly declining both forms cannot pass.
2. Include adjacent openers, repeated comments, nested hints, writes and `SELECT /*+ JOIN_PREFIX(a,b) */ a.id, b.value FROM a JOIN b ON b.id = a.id WHERE a.id = ?`. Verify AST-only SELECTs stay AST-only and existing restarted queries retain hints. The trap catches Peggy calls only. Check restarts separately with test-only tracing outside timing. Run the ordinary correctness tests with the trap off, including options that already require Peggy.
3. **Measure both forms.** With tracing and the trap off, warm both builds. Time identical unhinted inputs on each build and the corresponding hinted inputs separately. Include short SELECTs, writes and the hinted join. Use in-memory inputs, five paired runs alternating build order and separate results per API. Keep I/O, guards and serialization outside timing.
4. Report median time per statement and paired variation. Separate fast and fallback inputs. Fix any reproducible unhinted slowdown. On fast queries report the incremental cost of reading hints against the same plain SQL on the candidate. Skip external workloads and broad performance investigations.

## Release build

Use a clean copy of the candidate package without old builds or ignored reports. Install from the lockfile. Run the normal build, including all dialect bundles. Do not substitute the MySQL-only build for it.

```sh
npm ci
mkdir -p bench-results
npm run build
npm run build:mysql:peggy
npm run test:only
npm run test:types:mysql
npm pack --json --pack-destination bench-results > bench-results/pack.json
```

- Install the actual tarball into a temporary project under `bench-results/`. Resolve `node-sql-parser` and `node-sql-parser/build/mysql` with require and import, then load `node-sql-parser/umd` and `node-sql-parser/umd/mysql`. Assert that resolved files come from the installed package. Check the browser global in a clean context. Confirm all declared runtime exports exist and no test, scratch or Peggy-only files leak into the tarball.
- Smoke-test each entry point with a plain SELECT, a hinted SELECT and a hinted write. Check the exported parser loads, results satisfy the public types and the hint survives serialization. Run the full corpus type check once on the production MySQL build.

## Corpus type check

**The boundary is the parser's public types.** Check all available package-local SQL inputs with the current build. There is no requirement to recover the old 25,610 calls, match a manifest hash, reproduce historical ASTs or errors, run a variant sweep, or refresh a reference. Do not inspect or run application code.

The type suite above regenerates guards from [the MySQL declarations](types/mysql.d.ts) and runs the strict compile checks. Run this from the package directory to check both APIs on every positive fixture without loading a comparison parser.

```sh
node --import tsx --input-type=module <<'NODE'
import { Parser } from './build/mysql.mjs'
import { splitFixture } from './bench/fixture-manifest.mjs'
import { isAST, isTableColumnAst } from './test/types/mysql/types.guard.ts'
import { eachAst } from './difftest/guard-util.mts'
import { readFileSync, readdirSync } from 'node:fs'
import assert from 'node:assert/strict'
const dir = 'test/types/mysql'
const p = new Parser(), options = { database: 'MySQL' }
let checked = 0
for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
  const sqls = splitFixture(readFileSync(dir + '/' + file, 'utf8'))
  for (const [i, sql] of sqls.entries()) {
    const id = file + '#' + (i + 1)
    const result = p.parse(sql, options)
    assert.ok(isTableColumnAst(result), id + ' parse')
    for (const stmt of eachAst(result.ast)) assert.ok(isAST(stmt), id + ' parse.ast')
    for (const stmt of eachAst(p.astify(sql, options))) assert.ok(isAST(stmt), id + ' astify')
    checked++
  }
}
assert.ok(checked > 0)
console.log(checked, 'positive fixtures passed on both APIs')
NODE
```

- Apply these checks to any additional SQL corpus already available inside the package. For mixed inputs, count intentional syntax rejections separately. Unexpected exceptions and rejected positive tests are parser failures. Never count a skipped input, undefined result or empty statement array as a successful type check.
- Include nested statements, multi-statement arrays and the public list fields. For a failure, report the smallest SQL example, API, field path, expected type and actual value shape. Add a focused regression case. Keep declaration changes separate.
- Once the returned values pass the type checks, move on. Do not compare corpus outputs to Peggy, prior snapshots or application expectations. Skip the external workload readers and aggregate verification commands.

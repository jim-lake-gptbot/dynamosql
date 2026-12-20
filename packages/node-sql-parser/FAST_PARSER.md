# MySQL implementation and verification

Run from `packages/node-sql-parser/` with Node 24 and the package lockfile. Keep every read, edit, input and test in this package. Follow the [work order](BENCH_TODO.md) and update the [results](BENCH_TODO_STATUS.md). Put temporary scripts and reports under ignored `bench-results/`.

## Before editing

```sh
npm run build:mysql
npm run build:mysql:peggy
mkdir -p bench-results/control
cp build/mysql.mjs bench-results/control/mysql.mjs
node --import tsx bench/fixture-routes.mts --build bench-results/control/mysql.mjs --out bench-results/control/routes
```

The [fixture report](bench/fixture-routes.mts) measures astify. Get ordered inputs from `(await buildFixtureManifest()).inputs` in [fixture-manifest.mjs](bench/fixture-manifest.mjs). Preserve IDs, bytes and duplicates. For each API separately, classify every control input in a release process with `MYSQL_FAST_ONLY_TRAP=1`. Record only `FastOnlyTrap` as a fallback, with reason, position and token. Fail on other exceptions. Save original fast and declined ID sets. Repeat on the candidate and compare by ID. Use the trap only for routing.

## During development

- Rebuild changed code before testing. Several specs directly load `bench-results/peggy-build/mysql.js`. Build Peggy before running those tests on a clean checkout and after each grammar edit. Regenerate guards with `npm run generate:guards:mysql` after changing declarations.
- Run the affected specs with `node --import tsx --test test/types/mysql/<name>.spec.ts`. Repeat using `NODE_SQL_PARSER_BUILD=../../../bench-results/peggy-build/mysql.js` for tests using [parser-loader.mjs](test/types/mysql/parser-loader.mjs). Use `npm run test:mysql:quick` for a short regression check.
- For every syntax change assert independent expected fields and invalid neighbors. Include mixed case, comments, quoted identifiers, parameters, location mode, trailing tokens, semicolons and reuse after failure. Check sqlify on a copy and reparse it. Confirm statement boundaries, clause ownership and metadata survive. Resolve disputed forms using MySQL 8.4 syntax and the relevant SQL mode. Separate syntax errors from name resolution or execution failures.

## Final package checks

```sh
npm run build:mysql
npm run build:mysql:peggy
npm run typecheck:src
npm run lint
npm run test:types:mysql
npm run test:mysql:quick
node --import tsx bench/fixture-routes.mts --build build/mysql.mjs --out bench-results/candidate/routes
node bench/peggy-vs-release.mjs --only fixtures,edge --release build/mysql.mjs --peggy bench-results/peggy-build/mysql.mjs
```

Compare full parse results with the trap unset. The following check includes top-level lists, ASTs and guards for all currently accepted package fixtures.

```sh
node --import tsx --input-type=module <<'NODE'
import assert from 'node:assert/strict'
import { Parser } from './build/mysql.mjs'
import { Parser as Peggy } from './bench-results/peggy-build/mysql.mjs'
import { buildFixtureManifest } from './bench/fixture-manifest.mjs'
import { isAST, isTableColumnAst } from './test/types/mysql/types.guard.ts'
const release = new Parser(), peggy = new Peggy(), options = { database: 'MySQL' }
const { inputs } = await buildFixtureManifest()
for (const { id, sql } of inputs) {
  const result = release.parse(sql, options)
  assert.deepStrictEqual(result, peggy.parse(sql, options), id)
  assert.deepStrictEqual(result.ast, release.astify(sql, options), id)
  assert.ok(isTableColumnAst(result), id)
  for (const stmt of [result.ast].flat()) assert.ok(isAST(stmt), id)
}
console.log(inputs.length, 'fixtures passed')
NODE
```

The frozen Peggy reference predates the grammar changes at 8522962. Use the fresh Peggy-only build for behavioral comparisons. The aggregate verification, reference refresh and `--only parse` commands load an external workload. Leave them and the frozen files alone. Keep the timing population fixed. Add regression cases in focused specs. Report intentional changes against the saved control separately.

## Measure speed

- Run uninstrumented bundles sequentially in fresh processes with one reused parser, separate `astify` and `parse` runs and `{ database: 'MySQL' }`. Load inputs before timing. Exclude tracing, guards and serialization. Fail on unexpected errors.
- Screen each change on its target group and the original fast IDs. Confirm the final candidate on those groups and the complete fixture set. Keep the same input order for each pair. Alternate control first and candidate first, at least three pairs per order, three warm-up passes and five samples per process. Repeat short passes for at least 250 ms per sample.
- Record median ms/pass, spread, candidate/control ratios by order and identical-build noise. Require repeatable improvement on the target without a repeatable slowdown on existing fast inputs or the full set. Report noisy results as inconclusive. Count newly supported SQL separately from timed speedups.

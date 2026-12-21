import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'

// CTE optimizer hints. Each statement puts a hint on one owner: the CTE body's first branch
// (with[i].stmt.ast), a later branch of that body (its _next chain), or the root SELECT. The
// owner walk below lists every path that carries optimizer_hints, so an extra owner fails.
// MYSQL_FAST_ONLY_TRAP=1 makes the release build throw FastOnlyTrap instead of entering Peggy, so
// a statement that completes under the trap was parsed by the fast parser alone.

const TRAP = 'MYSQL_FAST_ONLY_TRAP'
const opts = { database: 'MySQL' }
const parser = new Parser()

type Hint = { name: string; queryBlock: string }

const CASES: Array<{ label: string; sql: string; owners: Record<string, Hint[]> }> = [
  {
    label: 'plain CTE control has no hints',
    sql: 'WITH c AS (SELECT 1 UNION ALL SELECT 2) SELECT * FROM c',
    owners: {},
  },
  {
    label: 'hint on the CTE seed branch',
    sql: 'WITH c AS (SELECT /*+ QB_NAME(seed) */ 1 UNION ALL SELECT 2) SELECT * FROM c',
    owners: { 'with.0.stmt.ast.optimizer_hints': [{ name: 'QB_NAME', queryBlock: 'seed' }] },
  },
  {
    label: 'hint on the outer SELECT',
    sql: 'WITH c AS (SELECT 1 UNION ALL SELECT 2) SELECT /*+ QB_NAME(main) */ * FROM c',
    owners: { 'optimizer_hints': [{ name: 'QB_NAME', queryBlock: 'main' }] },
  },
  {
    label: 'hints on seed, step and outer SELECT',
    sql: 'WITH c AS (SELECT /*+ QB_NAME(seed) */ 1 UNION ALL SELECT /*+ QB_NAME(step) */ 2) SELECT /*+ QB_NAME(main) */ * FROM c',
    owners: {
      'with.0.stmt.ast.optimizer_hints': [{ name: 'QB_NAME', queryBlock: 'seed' }],
      'with.0.stmt.ast._next.optimizer_hints': [{ name: 'QB_NAME', queryBlock: 'step' }],
      'optimizer_hints': [{ name: 'QB_NAME', queryBlock: 'main' }],
    },
  },
  {
    label: 'recursive CTE with hints on seed, step and outer SELECT',
    sql: 'WITH RECURSIVE c(n) AS (SELECT /*+ QB_NAME(seed) */ 1 UNION ALL SELECT /*+ QB_NAME(step) */ n+1 FROM c WHERE n < 3) SELECT /*+ QB_NAME(main) */ n FROM c',
    owners: {
      'with.0.stmt.ast.optimizer_hints': [{ name: 'QB_NAME', queryBlock: 'seed' }],
      'with.0.stmt.ast._next.optimizer_hints': [{ name: 'QB_NAME', queryBlock: 'step' }],
      'optimizer_hints': [{ name: 'QB_NAME', queryBlock: 'main' }],
    },
  },
  {
    label: 'two CTEs, each with a seed hint, and an outer SELECT hint',
    sql: 'WITH c1 AS (SELECT /*+ QB_NAME(s1) */ 1 UNION ALL SELECT 2), c2 AS (SELECT /*+ QB_NAME(s2) */ 3 UNION ALL SELECT 4) SELECT /*+ QB_NAME(main) */ * FROM c1, c2',
    owners: {
      'with.0.stmt.ast.optimizer_hints': [{ name: 'QB_NAME', queryBlock: 's1' }],
      'with.1.stmt.ast.optimizer_hints': [{ name: 'QB_NAME', queryBlock: 's2' }],
      'optimizer_hints': [{ name: 'QB_NAME', queryBlock: 'main' }],
    },
  },
]

// Every path, relative to the root, whose object carries an optimizer_hints key.
function ownerPaths(root: unknown): string[] {
  const found: string[] = []
  const walk = (node: unknown, path: string): void => {
    if (node === null || typeof node !== 'object') return
    if (Array.isArray(node)) {
      node.forEach((item, i) => walk(item, path === '' ? String(i) : `${path}.${i}`))
      return
    }
    const record = node as Record<string, unknown>
    if ('optimizer_hints' in record) found.push(path === '' ? 'optimizer_hints' : `${path}.optimizer_hints`)
    for (const key of Object.keys(record)) {
      if (key === 'optimizer_hints') continue
      walk(record[key], path === '' ? key : `${path}.${key}`)
    }
  }
  walk(root, '')
  return found.sort()
}

// The hint value at a dot path from the root, where the path ends at an optimizer_hints key.
function hintsAt(root: unknown, path: string): Hint[] {
  let cur: unknown = root
  for (const key of path.split('.')) {
    cur = (cur as Record<string, unknown>)[key]
  }
  return cur as Hint[]
}

function expectedOwners(owners: Record<string, Hint[]>): string[] {
  return Object.keys(owners).sort()
}

// Runs fn with the trap on. Returns 'fast' when it completes, and 'peggy' when it throws FastOnlyTrap.
function routeOf(fn: () => unknown): 'fast' | 'peggy' {
  process.env[TRAP] = '1'
  try {
    fn()
    return 'fast'
  } catch (e) {
    if (e instanceof Error && e.name === 'FastOnlyTrap') return 'peggy'
    throw e
  } finally {
    delete process.env[TRAP]
  }
}

for (const { label, sql, owners } of CASES) {
  test(`${label}: astify owners`, () => {
    const ast = parser.astify(sql, opts)
    assert.deepStrictEqual(ownerPaths(ast), expectedOwners(owners), sql)
    for (const [path, hints] of Object.entries(owners)) {
      assert.deepStrictEqual(hintsAt(ast, path), hints, `${sql} at ${path}`)
    }
  })

  test(`${label}: parse().ast owners`, () => {
    const ast = parser.parse(sql, opts).ast
    assert.deepStrictEqual(ownerPaths(ast), expectedOwners(owners), sql)
    for (const [path, hints] of Object.entries(owners)) {
      assert.deepStrictEqual(hintsAt(ast, path), hints, `${sql} at ${path}`)
    }
  })

  test(`${label}: fast route under the trap`, () => {
    assert.equal(routeOf(() => parser.astify(sql, opts)), 'fast', sql)
    assert.equal(routeOf(() => parser.parse(sql, opts)), 'fast', sql)
  })

  test(`${label}: sqlify round-trip keeps the owners`, () => {
    const ast = parser.astify(sql, opts)
    const printed = parser.sqlify(ast, opts)
    const reparsed = parser.astify(printed, opts)
    assert.deepStrictEqual(ownerPaths(reparsed), expectedOwners(owners), printed)
    for (const [path, hints] of Object.entries(owners)) {
      assert.deepStrictEqual(hintsAt(reparsed, path), hints, `${printed} at ${path}`)
    }
  })

  test(`${label}: includeLocations keeps the owners and hints`, () => {
    const located = parser.astify(sql, { ...opts, parseOptions: { includeLocations: true } })
    assert.deepStrictEqual(ownerPaths(located), expectedOwners(owners), sql)
    assert.deepStrictEqual(ownerPaths(parser.astify(sql, opts)), expectedOwners(owners), sql)
    for (const [path, hints] of Object.entries(owners)) {
      assert.deepStrictEqual(hintsAt(located, path), hints, `${sql} at ${path}`)
    }
  })

  test(`${label}: invalid trailing SQL is still rejected`, () => {
    // MySQL 8.4 reads a bare word after FROM c as an alias, so the suffix is a stray `)`, which it rejects.
    assert.throws(() => parser.astify(`${sql} ) garbage`, opts))
    assert.throws(() => parser.parse(`${sql} ) garbage`, opts))
  })
}

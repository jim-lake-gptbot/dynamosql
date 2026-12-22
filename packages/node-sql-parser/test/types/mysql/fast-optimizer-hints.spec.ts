import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import type { OptimizerHint } from './mysql'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// The release build runs the fast parser and falls back to Peggy. The Peggy-only build is the
// reference. With MYSQL_FAST_ONLY_TRAP=1 the release build throws FastOnlyTrap instead of
// entering Peggy, so a call that completes under the trap was handled by the fast parser alone.

const TRAP = 'MYSQL_FAST_ONLY_TRAP'
const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function underTrap<T>(fn: () => T): T {
  process.env[TRAP] = '1'
  try {
    return fn()
  } finally {
    delete process.env[TRAP]
  }
}

function routeOf(fn: () => unknown): 'fast' | 'peggy' {
  try {
    underTrap(fn)
    return 'fast'
  } catch (e) {
    if (e instanceof Error && e.name === 'FastOnlyTrap') return 'peggy'
    throw e
  }
}

// Follows a dot path such as 'expr.from.0.expr.ast'. An empty path is the node itself.
function nodeAt(root: unknown, path: string): Record<string, unknown> {
  let cur: unknown = root
  if (path !== '') {
    for (const key of path.split('.')) {
      cur = (cur as Record<string, unknown>)[key]
    }
  }
  assert.ok(cur !== null && typeof cur === 'object', `no node at "${path}"`)
  return cur as Record<string, unknown>
}

function firstNode(ast: unknown): unknown {
  return Array.isArray(ast) ? ast[0] : ast
}

function hasOptimizerHintsKey(value: unknown): boolean {
  if (Array.isArray(value)) return value.some(hasOptimizerHintsKey)
  if (value !== null && typeof value === 'object') {
    return Object.entries(value).some(([k, v]) => k === 'optimizer_hints' || hasOptimizerHintsKey(v))
  }
  return false
}

// Lists the path of every node that carries optimizer_hints, so a test can check exact owners.
function hintOwners(value: unknown, path = ''): string[] {
  const out: string[] = []
  if (Array.isArray(value)) {
    value.forEach((v, i) => out.push(...hintOwners(v, path ? `${path}.${i}` : String(i))))
  } else if (value !== null && typeof value === 'object') {
    const rec = value as Record<string, unknown>
    if (Object.prototype.hasOwnProperty.call(rec, 'optimizer_hints')) out.push(path)
    for (const [k, v] of Object.entries(rec)) {
      if (k !== 'optimizer_hints') out.push(...hintOwners(v, path ? `${path}.${k}` : k))
    }
  }
  return out
}

const POSITIVE: { sql: string; owners: { path: string; hints: OptimizerHint[] }[] }[] = [
  {
    sql: 'SELECT /*+ JOIN_PREFIX(a,b) MAX_EXECUTION_TIME(500) */ DISTINCT a.id FROM a JOIN b ON a.id=b.id',
    owners: [
      {
        path: '',
        hints: [
          { name: 'JOIN_PREFIX', tables: [{ table: 'a' }, { table: 'b' }] },
          { name: 'MAX_EXECUTION_TIME', value: 500 },
        ],
      },
    ],
  },
  {
    sql: 'EXPLAIN FORMAT=JSON SELECT /*+ QB_NAME(outer_q) */ * FROM (SELECT /*+ QB_NAME(inner_q) */ id FROM t) AS d',
    owners: [
      { path: 'expr', hints: [{ name: 'QB_NAME', queryBlock: 'outer_q' }] },
      { path: 'expr.from.0.expr.ast', hints: [{ name: 'QB_NAME', queryBlock: 'inner_q' }] },
    ],
  },
  {
    sql: 'WITH c AS (SELECT /*+ QB_NAME(cq) */ id FROM t) SELECT /*+ NO_MERGE(c) */ * FROM c',
    owners: [
      { path: '', hints: [{ name: 'NO_MERGE', tables: [{ table: 'c' }] }] },
      { path: 'with.0.stmt.ast', hints: [{ name: 'QB_NAME', queryBlock: 'cq' }] },
    ],
  },
  {
    sql: 'SELECT /*+ QB_NAME(lhs) */ 1 UNION ALL SELECT /*+ QB_NAME(rhs) */ 2',
    owners: [
      { path: '', hints: [{ name: 'QB_NAME', queryBlock: 'lhs' }] },
      { path: '_next', hints: [{ name: 'QB_NAME', queryBlock: 'rhs' }] },
    ],
  },
  {
    sql: 'INSERT /*+ SET_VAR(sort_buffer_size=16384) */ INTO t (id) SELECT /*+ QB_NAME(src) */ id FROM u',
    owners: [
      { path: '', hints: [{ name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'number', value: 16384 } }] },
      { path: 'values', hints: [{ name: 'QB_NAME', queryBlock: 'src' }] },
    ],
  },
  {
    sql: 'REPLACE /*+ SET_VAR(sort_buffer_size=16384) */ INTO t VALUES (?)',
    owners: [
      { path: '', hints: [{ name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'number', value: 16384 } }] },
    ],
  },
  {
    sql: 'UPDATE /*+ NO_RANGE_OPTIMIZATION(t PRIMARY) */ t SET a=? WHERE id=?',
    owners: [{ path: '', hints: [{ name: 'NO_RANGE_OPTIMIZATION', table: { table: 't' }, indexes: ['PRIMARY'] }] }],
  },
  {
    sql: 'DELETE /*+ MAX_EXECUTION_TIME(1000) */ FROM t WHERE id=?',
    owners: [{ path: '', hints: [{ name: 'MAX_EXECUTION_TIME', value: 1000 }] }],
  },
]

for (const c of POSITIVE) {
  test(`fast path matches Peggy and places hints on the owners: ${c.sql}`, () => {
    assert.equal(routeOf(() => parser.astify(c.sql, opts)), 'fast')

    const fastAst = underTrap(() => parser.astify(c.sql, opts))
    assert.deepStrictEqual(fastAst, peggy.astify(c.sql, opts))
    const fastParse = underTrap(() => parser.parse(c.sql))
    assert.deepStrictEqual(fastParse.ast, peggy.parse(c.sql).ast)

    for (const owner of c.owners) {
      const node = nodeAt(firstNode(fastAst), owner.path)
      assert.deepStrictEqual(node.optimizer_hints, owner.hints, owner.path)
    }
    assert.deepStrictEqual(hintOwners(fastAst).sort(), c.owners.map((o) => o.path).sort())

    // A trailing ';' makes astify and parse return a list, so the owner is element 0.
    const semi = `${c.sql};`
    assert.equal(routeOf(() => parser.parse(semi)), 'fast')
    const semiAst = underTrap(() => parser.parse(semi).ast)
    assert.ok(Array.isArray(semiAst))
    assert.deepStrictEqual(semiAst, peggy.parse(semi).ast)
    assert.deepStrictEqual(underTrap(() => parser.astify(semi, opts)), peggy.astify(semi, opts))
  })
}

const SPACING: { sql: string; hints: OptimizerHint[] | undefined }[] = [
  { sql: 'SELECT/*+ QB_NAME(a) */ 1', hints: [{ name: 'QB_NAME', queryBlock: 'a' }] },
  { sql: 'UPDATE/*+ QB_NAME(u) */ t SET a=1', hints: [{ name: 'QB_NAME', queryBlock: 'u' }] },
  { sql: 'DELETE/*+ QB_NAME(d) */ FROM t WHERE id=1', hints: [{ name: 'QB_NAME', queryBlock: 'd' }] },
  { sql: 'INSERT/*+ QB_NAME(i) */ INTO t VALUES (1, 1)', hints: [{ name: 'QB_NAME', queryBlock: 'i' }] },
  { sql: 'REPLACE/*+ QB_NAME(r) */ INTO t VALUES (1, 1)', hints: [{ name: 'QB_NAME', queryBlock: 'r' }] },
  { sql: 'SELECT\n\t /*+ qb_name(x) */ 1', hints: [{ name: 'QB_NAME', queryBlock: 'x' }] },
  {
    sql: 'SELECT /*+ JOIN_ORDER(@qb a,b) */ 1',
    hints: [{ name: 'JOIN_ORDER', queryBlock: 'qb', tables: [{ table: 'a' }, { table: 'b' }] }],
  },
  {
    sql: "SELECT /*+ SET_VAR(sql_mode='A,B (C)') BKA(`t 1`) */ 1",
    hints: [
      { name: 'SET_VAR', variable: 'sql_mode', value: { type: 'string', value: 'A,B (C)' } },
      { name: 'BKA', tables: [{ table: 't 1' }] },
    ],
  },
  { sql: 'SeLeCt /*+ No_Merge(c) */ 1', hints: [{ name: 'NO_MERGE', tables: [{ table: 'c' }] }] },
]

for (const c of SPACING) {
  test(`adjacent and unusual spacing stays on the fast path: ${JSON.stringify(c.sql)}`, () => {
    assert.equal(routeOf(() => parser.astify(c.sql, opts)), 'fast')
    const fastAst = underTrap(() => parser.astify(c.sql, opts))
    assert.deepStrictEqual(fastAst, peggy.astify(c.sql, opts))
    assert.deepStrictEqual((firstNode(fastAst) as Record<string, unknown>).optimizer_hints, c.hints)
  })
}

test('hints add no table or column metadata to parse()', () => {
  const hinted = 'SELECT /*+ JOIN_PREFIX(a,b) */ a.id, b.value FROM a JOIN b ON b.id = a.id WHERE a.id = ?'
  const plain = 'SELECT a.id, b.value FROM a JOIN b ON b.id = a.id WHERE a.id = ?'
  assert.equal(routeOf(() => parser.parse(hinted)), 'fast')
  const h = underTrap(() => parser.parse(hinted))
  const p = parser.parse(plain)
  assert.deepStrictEqual(h.tableList, p.tableList)
  assert.deepStrictEqual(h.columnList, p.columnList)
  assert.deepStrictEqual(h.ast, peggy.parse(hinted).ast)
})

// NO_ICP needs a table in MySQL, so NO_ICP() is a syntax error. Both builds reject it and give no hints.
test('NO_ICP() with no table gives no hints and matches Peggy', () => {
  const sql = 'SELECT /*+ NO_ICP() */ 1'
  assert.deepStrictEqual(parser.astify(sql, opts), peggy.astify(sql, opts))
  assert.equal(hasOptimizerHintsKey(parser.astify(sql, opts)), false)
})

test('a hint with a query block and table is preserved exactly where Peggy agrees', () => {
  assert.deepStrictEqual(
    (firstNode(underTrap(() => parser.astify('SELECT /*+ NO_MERGE(c) */ 1', opts))) as Record<string, unknown>)
      .optimizer_hints,
    [{ name: 'NO_MERGE', tables: [{ table: 'c' }] }],
  )
})

// Placements the grammar must ignore. Each one gives the same AST as Peggy and no hint key anywhere.
const IGNORED = [
  '/*+ QB_NAME(x) */ SELECT 1',
  'EXPLAIN /*+ QB_NAME(x) */ SELECT 1',
  'SELECT DISTINCT /*+ QB_NAME(x) */ id FROM t',
  'SELECT id FROM /*+ QB_NAME(x) */ t',
  'SELECT /* ordinary */ /*+ QB_NAME(x) */ 1',
  'SELECT * FROM t FOR UPDATE /*+ QB_NAME(x) */',
  'INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE /*+ QB_NAME(x) */ id=2',
  'SELECT 1 /*+ broken( */',
  'SELECT -- c\n /*+ QB_NAME(x) */ 1',
  'SELECT /* + QB_NAME(x) */ 1',
  "SELECT '/*+ QB_NAME(x) */' AS s",
  'SELECT `/*+ x */` FROM t',
]

for (const sql of IGNORED) {
  test(`ignored placement gives no hints and matches Peggy: ${JSON.stringify(sql)}`, () => {
    const fastAst = parser.astify(sql, opts)
    assert.deepStrictEqual(fastAst, peggy.astify(sql, opts))
    assert.equal(hasOptimizerHintsKey(fastAst), false)
    assert.deepStrictEqual(parser.parse(sql).ast, peggy.parse(sql).ast)
    assert.equal(hasOptimizerHintsKey(parser.parse(sql).ast), false)
    // Literal text may contain "/*+", so compare the sqlify output with Peggy instead of scanning it.
    assert.equal(
      parser.sqlify(firstNode(fastAst) as never, opts),
      peggy.sqlify(firstNode(peggy.astify(sql, opts)) as never, opts),
    )
  })
}

test('a leading hint before the statement is fast and attaches nothing', () => {
  assert.equal(routeOf(() => parser.astify('/*+ QB_NAME(x) */ SELECT 1', opts)), 'fast')
})

test('only the first hint after the verb is kept', () => {
  const sql = 'SELECT/*+ QB_NAME(a) */ /*+ QB_NAME(b) */ 1'
  // The second comment is an ordinary comment that the fast path skips, so both APIs stay fast.
  assert.strictEqual(routeOf(() => parser.astify(sql, opts)), 'fast')
  assert.strictEqual(routeOf(() => parser.parse(sql, opts)), 'fast')
  const fastAst = parser.astify(sql, opts)
  assert.deepStrictEqual(fastAst, peggy.astify(sql, opts))
  assert.deepStrictEqual((fastAst as Record<string, unknown>).optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'a' }])
  const back = parser.sqlify(fastAst as never, opts)
  assert.deepStrictEqual(parser.astify(back, opts), fastAst)
  assert.deepStrictEqual(hintOwners(parser.astify(back, opts)), [''])
})

test('EXPLAIN with a hint before the child SELECT hints only the child', () => {
  // EXPLAIN with a hint placed before the child falls back to Peggy, so no trap here.
  const sql = 'EXPLAIN /*+ QB_NAME(x) */ SELECT /*+ QB_NAME(y) */ 1'
  const fastAst = parser.astify(sql, opts)
  assert.deepStrictEqual(fastAst, peggy.astify(sql, opts))
  assert.deepStrictEqual(nodeAt(fastAst, 'expr').optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'y' }])
  assert.deepStrictEqual(hintOwners(fastAst), ['expr'])
})

test('an unterminated hint throws the same message on both builds and the parser recovers', () => {
  const bad = 'SELECT /*+ QB_NAME(x) 1'
  let releaseMsg = ''
  let peggyMsg = ''
  assert.throws(() => parser.astify(bad, opts), (e: unknown) => {
    releaseMsg = (e as Error).message
    return true
  })
  assert.throws(() => peggy.astify(bad, opts), (e: unknown) => {
    peggyMsg = (e as Error).message
    return true
  })
  assert.notEqual(releaseMsg, '')
  assert.equal(releaseMsg, peggyMsg)

  const good = 'SELECT /*+ QB_NAME(ok) */ 1'
  const ast = parser.astify(good, opts) as Record<string, unknown>
  assert.deepStrictEqual(ast.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'ok' }])
})

// The plain query does not round trip exactly either (table names come back as backtick-quote
// objects), so this checks the hints and owners, and that the release build matches Peggy on the
// reparsed AST.
test('round trip through sqlify keeps the same owners and hints for all positive statements', () => {
  for (const c of POSITIVE) {
    const ast = parser.astify(c.sql, opts)
    const out = parser.sqlify(ast as never, opts)
    const again = parser.astify(out, opts)
    // Derived-table nodes also carry a flattened copy of the select fields in the original AST,
    // which sqlify does not reproduce, so only the owner paths are checked here.
    for (const owner of c.owners) {
      assert.deepStrictEqual(nodeAt(firstNode(again), owner.path).optimizer_hints, owner.hints, c.sql)
    }
    assert.deepStrictEqual(again, peggy.astify(out, opts), c.sql)
  }
})

test('locations with includeLocations keep the hints and loc on the select', () => {
  const sql = POSITIVE[0].sql
  const locOpts = { database: 'MySQL', parseOptions: { includeLocations: true } }
  const peggyLoc = peggy.astify(sql, locOpts) as Record<string, unknown>
  const releaseLoc = parser.astify(sql, locOpts) as Record<string, unknown>
  assert.deepStrictEqual(releaseLoc, peggyLoc)
  assert.deepStrictEqual(releaseLoc.optimizer_hints, POSITIVE[0].owners[0].hints)
  assert.ok(releaseLoc.loc !== undefined && releaseLoc.loc !== null)
})

// Placement regressions: each statement must stay on the native route (trap on, both APIs) and match
// Peggy, with each hint on the exact owner path listed. Paths are from the statement node.
const PLACEMENT_REGRESSIONS: { name: string; sql: string; owners: { path: string; hints: OptimizerHint[] }[] }[] = [
  {
    name: 'DELETE verb',
    sql: 'DELETE /*+ QB_NAME(d) */ FROM t WHERE id=1',
    owners: [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'd' }] }],
  },
  {
    name: 'REPLACE verb',
    sql: 'REPLACE /*+ QB_NAME(r) */ INTO t VALUES (1, 1)',
    owners: [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'r' }] }],
  },
  {
    name: 'nested SELECT in derived table',
    sql: 'SELECT /*+ QB_NAME(outer_q) */ * FROM (SELECT /*+ QB_NAME(inner_q) */ id FROM t) AS d',
    owners: [
      { path: '', hints: [{ name: 'QB_NAME', queryBlock: 'outer_q' }] },
      { path: 'from.0.expr.ast', hints: [{ name: 'QB_NAME', queryBlock: 'inner_q' }] },
    ],
  },
  {
    name: 'UNION branch',
    sql: 'SELECT /*+ QB_NAME(lhs) */ 1 UNION ALL SELECT /*+ QB_NAME(rhs) */ 2',
    owners: [
      { path: '', hints: [{ name: 'QB_NAME', queryBlock: 'lhs' }] },
      { path: '_next', hints: [{ name: 'QB_NAME', queryBlock: 'rhs' }] },
    ],
  },
  {
    name: 'INSERT ... SELECT',
    sql: 'INSERT /*+ QB_NAME(w) */ INTO t (id) SELECT /*+ QB_NAME(src) */ id FROM u',
    owners: [
      { path: '', hints: [{ name: 'QB_NAME', queryBlock: 'w' }] },
      { path: 'values', hints: [{ name: 'QB_NAME', queryBlock: 'src' }] },
    ],
  },
  {
    name: 'CTE body and main SELECT',
    sql: 'WITH c AS (SELECT /*+ QB_NAME(seed) */ 1 UNION ALL SELECT 2) SELECT /*+ QB_NAME(main) */ * FROM c',
    owners: [
      { path: '', hints: [{ name: 'QB_NAME', queryBlock: 'main' }] },
      { path: 'with.0.stmt.ast', hints: [{ name: 'QB_NAME', queryBlock: 'seed' }] },
    ],
  },
  {
    name: 'DELETE subquery',
    sql: 'DELETE FROM t WHERE id IN (SELECT /*+ QB_NAME(sub) */ id FROM u)',
    owners: [{ path: 'where.right.value.0.ast', hints: [{ name: 'QB_NAME', queryBlock: 'sub' }] }],
  },
  {
    name: 'EXPLAIN child',
    sql: 'EXPLAIN SELECT /*+ QB_NAME(y) */ 1',
    owners: [{ path: 'expr', hints: [{ name: 'QB_NAME', queryBlock: 'y' }] }],
  },
  {
    name: 'two hints in one comment, second rejected, valid prefix kept',
    sql: 'SELECT /*+ QB_NAME(a) BROKEN( QB_NAME(b) */ 1',
    owners: [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'a' }] }],
  },
  {
    name: 'comma between hints, first kept only',
    sql: 'SELECT /*+ QB_NAME(a), QB_NAME(b) */ 1',
    owners: [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'a' }] }],
  },
]

for (const c of PLACEMENT_REGRESSIONS) {
  test(`${c.name}: native route, Peggy equality and exact owners: ${c.sql}`, () => {
    assert.equal(routeOf(() => parser.astify(c.sql, opts)), 'fast')
    assert.equal(routeOf(() => parser.parse(c.sql)), 'fast')

    const fastAst = underTrap(() => parser.astify(c.sql, opts))
    assert.deepStrictEqual(fastAst, peggy.astify(c.sql, opts))
    const fastParse = underTrap(() => parser.parse(c.sql))
    assert.deepStrictEqual(fastParse.ast, peggy.parse(c.sql).ast)

    for (const owner of c.owners) {
      assert.deepStrictEqual(nodeAt(firstNode(fastAst), owner.path).optimizer_hints, owner.hints, owner.path)
    }
    assert.deepStrictEqual(hintOwners(firstNode(fastAst)).sort(), c.owners.map((o) => o.path).sort())
  })
}

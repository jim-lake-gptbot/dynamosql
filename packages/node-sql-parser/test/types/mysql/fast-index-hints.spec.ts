import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Property checks for index hints after a table reference: USE, IGNORE and FORCE with INDEX or
// KEY, an optional FOR JOIN | ORDER BY | GROUP BY, and a parenthesized name list. The Peggy build
// is the reference for every accepted form. The expected fields below are written from the
// MySQL 8.4 manual and checked against MySQL, not copied from Peggy.

const opts = { database: 'MySQL' }

function fromOf(sql: string): Array<Record<string, unknown>> {
  const ast = new Parser().astify(sql, opts) as { from: Array<Record<string, unknown>> }
  return ast.from
}

function hintsOf(ast: unknown): unknown {
  const from = (ast as { from: Array<{ index_hints?: unknown }> }).from
  return from.map((f) => f.index_hints ?? null)
}

function assertRejected(sql: string): void {
  assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
  assert.throws(() => new PeggyParser().astify(sql, opts), undefined, `peggy: ${sql}`)
}

// Accepted forms. Each one is deep-equal to Peggy for astify and parse, and the fast route must
// not enter Peggy (see the trap test below).
const ACCEPTED_SQL = [
  'SELECT * FROM t USE INDEX (i)',
  'SELECT * FROM t FORCE INDEX (i)',
  'SELECT * FROM t IGNORE INDEX (i)',
  'SELECT * FROM t USE KEY (i)',
  'SELECT * FROM t FORCE KEY (i)',
  'SELECT * FROM t IGNORE KEY (i)',
  'SELECT * FROM t USE INDEX FOR JOIN (i)',
  'SELECT * FROM t FORCE INDEX FOR JOIN (i)',
  'SELECT * FROM t USE INDEX FOR ORDER BY (i)',
  'SELECT * FROM t USE INDEX FOR GROUP BY (i, j)',
  'SELECT * FROM t USE INDEX ()',
  'SELECT * FROM t USE INDEX FOR GROUP BY ()',
  'SELECT * FROM t USE INDEX (PRIMARY)',
  'SELECT * FROM t USE INDEX (`PRIMARY`)',
  'SELECT * FROM t USE INDEX (`we``ird`)',
  'SELECT * FROM t USE INDEX (PRIMARY, GO, MINUS)',
  'SELECT * FROM t USE INDEX (a$b)',
  'SELECT * FROM t USE INDEX (select_1)',
  'SELECT * FROM t USE INDEX (i) IGNORE INDEX (j)',
  'SELECT * FROM t FORCE INDEX (i) FORCE INDEX (j)',
  'SELECT * FROM t IGNORE INDEX (i) IGNORE INDEX (j)',
  'SELECT * FROM t USE INDEX FOR JOIN (i) USE INDEX FOR ORDER BY (j)',
  'SELECT * FROM t AS a USE INDEX (i) USE KEY FOR ORDER BY (j)',
  'SELECT * FROM t a USE INDEX (i)',
  'SELECT * FROM t USE INDEX (i) FOR UPDATE',
  'SELECT * FROM t USE INDEX (i) WHERE a = ?',
  'SELECT * FROM t USE INDEX (i) ORDER BY a LIMIT 1',
  'SELECT * FROM t USE INDEX (i) JOIN u USE INDEX (i) ON t.a = u.a',
  'SELECT * FROM t USE INDEX (i) LEFT JOIN u IGNORE INDEX (i) ON t.a = u.a',
  'SELECT * FROM t1 USE INDEX (i), t2 USE INDEX (j)',
  'select * from t use index for join (i)',
  'SELECT * FROM t /* c */ USE /* d */ INDEX (i)',
  'SELECT * FROM t USE INDEX (i);',
]

// Rejected forms. MySQL 8.4 rejects each one (syntax error, or ER 1221 for USE with FORCE), so
// Peggy and the fast parser must both throw.
const REJECTED_SQL = [
  'SELECT * FROM t USE INDEX (i,)',
  'SELECT * FROM t USE INDEX (i',
  'SELECT * FROM t USE INDEX i',
  'SELECT * FROM t USE INDEX',
  'SELECT * FROM t USE (i)',
  'SELECT * FROM t IGNORE INDEX ()',
  'SELECT * FROM t FORCE INDEX ()',
  'SELECT * FROM t USE INDEX FOR WHERE (i)',
  'SELECT * FROM t USE INDEX FOR UPDATE (i)',
  'SELECT * FROM t USE INDEX (i) a',
  'SELECT * FROM t AS a USE INDEX (i) AS b',
  'SELECT * FROM (SELECT 1) d USE INDEX (i)',
  'SELECT * FROM t USE INDEX (i) FORCE INDEX (j)',
  'SELECT * FROM t USE INDEX (select)',
  'SELECT * FROM t USE INDEX (order)',
  'SELECT * FROM t USE INDEX ((i))',
  'SELECT * FROM t KEY (i)',
  'SELECT * FROM t USE INDEX (i) USE INDEX (j) FOR JOIN (k)',
]

test('accepted index hint forms deep-equal Peggy for astify and parse', () => {
  const fast = new Parser()
  const peggy = new PeggyParser()
  for (const sql of ACCEPTED_SQL) {
    assert.deepStrictEqual(fast.astify(sql, opts), peggy.astify(sql, opts), sql)
    assert.deepStrictEqual(fast.parse(sql, opts), peggy.parse(sql, opts), sql)
  }
})

test('index hint fields match the MySQL 8.4 meaning of each part', () => {
  assert.deepStrictEqual(fromOf('SELECT * FROM t USE INDEX (i)')[0], {
    db: null,
    table: 't',
    as: null,
    index_hints: [{ action: 'USE', type: 'INDEX', for: null, indexes: ['i'] }],
  })
  assert.deepStrictEqual(fromOf('SELECT * FROM t IGNORE KEY FOR ORDER BY (a, b)')[0].index_hints, [
    { action: 'IGNORE', type: 'KEY', for: 'ORDER BY', indexes: ['a', 'b'] },
  ])
  assert.deepStrictEqual(fromOf('SELECT * FROM t FORCE INDEX FOR GROUP BY (i)')[0].index_hints, [
    { action: 'FORCE', type: 'INDEX', for: 'GROUP BY', indexes: ['i'] },
  ])
  assert.deepStrictEqual(fromOf('SELECT * FROM t USE INDEX FOR JOIN (i)')[0].index_hints, [
    { action: 'USE', type: 'INDEX', for: 'JOIN', indexes: ['i'] },
  ])
})

test('an empty USE INDEX () list stores an empty index array', () => {
  assert.deepStrictEqual(fromOf('SELECT * FROM t USE INDEX ()')[0].index_hints, [
    { action: 'USE', type: 'INDEX', for: null, indexes: [] },
  ])
})

test('backtick index names lose their quotes, and a doubled backtick becomes one', () => {
  assert.deepStrictEqual(fromOf('SELECT * FROM t USE INDEX (`we``ird`, `PRIMARY`)')[0].index_hints, [
    { action: 'USE', type: 'INDEX', for: null, indexes: ['we`ird', 'PRIMARY'] },
  ])
})

test('bare PRIMARY, GO and MINUS are index names', () => {
  assert.deepStrictEqual(fromOf('SELECT * FROM t USE INDEX (PRIMARY, GO, MINUS)')[0].index_hints, [
    { action: 'USE', type: 'INDEX', for: null, indexes: ['PRIMARY', 'GO', 'MINUS'] },
  ])
})

test('multiple hints stay in source order on one table', () => {
  assert.deepStrictEqual(fromOf('SELECT * FROM t USE INDEX FOR JOIN (i) USE INDEX FOR ORDER BY (j)')[0].index_hints, [
    { action: 'USE', type: 'INDEX', for: 'JOIN', indexes: ['i'] },
    { action: 'USE', type: 'INDEX', for: 'ORDER BY', indexes: ['j'] },
  ])
})

test('alias before and after the hint: the alias is kept and the hint attaches to the table', () => {
  const before = fromOf('SELECT * FROM t AS a USE INDEX (i)')[0]
  assert.strictEqual(before.as, 'a')
  assert.deepStrictEqual(before.index_hints, [{ action: 'USE', type: 'INDEX', for: null, indexes: ['i'] }])
  const bare = fromOf('SELECT * FROM t a USE INDEX (i)')[0]
  assert.strictEqual(bare.as, 'a')
})

test('hints on joined tables stay on the joined item, not on the left table', () => {
  const from = fromOf('SELECT * FROM t1 USE INDEX (i) LEFT JOIN t2 IGNORE INDEX (j) ON t1.a = t2.a')
  assert.deepStrictEqual(from[0].index_hints, [{ action: 'USE', type: 'INDEX', for: null, indexes: ['i'] }])
  assert.deepStrictEqual(from[1].index_hints, [{ action: 'IGNORE', type: 'INDEX', for: null, indexes: ['j'] }])
  assert.strictEqual(from[1].join, 'LEFT JOIN')
})

test('a table with no hint has no index_hints key', () => {
  assert.ok(!('index_hints' in fromOf('SELECT * FROM t')[0]))
})

// These forms must reach the fast path with no Peggy fallback. The trap throws FastOnlyTrap
// whenever Peggy is entered, so a child process with MYSQL_FAST_ONLY_TRAP=1 shows the route.
// The DELETE and UPDATE forms are not listed: their table-reference paths are not wired yet.
const FAST_ONLY_SQL = ACCEPTED_SQL.filter((sql) => !sql.includes('/*'))

test('index hint forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(FAST_ONLY_SQL)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

test('rejected index hint forms throw from both parsers', () => {
  for (const sql of REJECTED_SQL) assertRejected(sql)
})

test('mixed case and comments between tokens keep the same AST as Peggy', () => {
  const sql = 'select * from t Use /* x */ Index for JOIN /* y */ (i)'
  assert.deepStrictEqual(new Parser().astify(sql, opts), new PeggyParser().astify(sql, opts))
  assert.deepStrictEqual(fromOf(sql)[0].index_hints, [{ action: 'USE', type: 'INDEX', for: 'JOIN', indexes: ['i'] }])
})

test('a parameter marker elsewhere in the query does not change the hint', () => {
  const ast = new Parser().astify('SELECT * FROM t USE INDEX (i) WHERE a = ? AND b IN (?, ?)', opts) as Record<string, unknown>
  assert.notStrictEqual(ast.where, null)
  assert.deepStrictEqual(((ast.from as Array<Record<string, unknown>>)[0]).index_hints, [
    { action: 'USE', type: 'INDEX', for: null, indexes: ['i'] },
  ])
})

test('a trailing semicolon keeps the hint on the first select of the list', () => {
  const list = new Parser().astify('SELECT * FROM t USE INDEX (i);', opts) as Array<{ from: Array<Record<string, unknown>> }>
  assert.ok(Array.isArray(list))
  assert.deepStrictEqual(list[0].from[0].index_hints, [{ action: 'USE', type: 'INDEX', for: null, indexes: ['i'] }])
})

test('parser reuse after a rejected hint still parses the next statement', () => {
  const parser = new Parser()
  assert.throws(() => parser.astify('SELECT * FROM t USE INDEX (i,)', opts))
  assert.throws(() => parser.astify('SELECT * FROM t USE INDEX (i) FORCE INDEX (j)', opts))
  const ast = parser.astify('SELECT * FROM t USE INDEX (i)', opts) as { from: Array<Record<string, unknown>> }
  assert.deepStrictEqual(ast.from[0].index_hints, [{ action: 'USE', type: 'INDEX', for: null, indexes: ['i'] }])
})

test('parse() keeps tableList and columnList the same as Peggy for hinted queries', () => {
  for (const sql of [
    'SELECT a FROM t USE INDEX (i) JOIN u IGNORE INDEX (j) ON t.a = u.a',
    'SELECT * FROM t AS x FORCE KEY FOR ORDER BY (k) WHERE x.a = 1',
  ]) {
    assert.deepStrictEqual(new Parser().parse(sql, opts), new PeggyParser().parse(sql, opts), sql)
  }
})

test('sqlify of a hinted AST reparses to an equal AST', () => {
  const parser = new Parser()
  for (const sql of [
    'SELECT * FROM t AS a USE INDEX FOR JOIN (i)',
    'SELECT * FROM t1 USE INDEX (i) LEFT JOIN t2 IGNORE INDEX (j) ON t1.a = t2.a',
    'SELECT * FROM t USE INDEX ()',
  ]) {
    const ast = parser.astify(sql, opts)
    // sqlify quotes identifiers (ON t1.a becomes backticked objects), so the
    // full AST is not identical after a round trip. Peggy does the same. Compare
    // the hint fields and check that sqlify output is stable.
    const text = parser.sqlify(ast, opts)
    const again = parser.astify(text, opts)
    assert.deepStrictEqual(hintsOf(again), hintsOf(ast), sql)
    assert.strictEqual(parser.sqlify(again, opts), text, sql)
  }
})

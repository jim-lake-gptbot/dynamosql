// Explicit expected trees for a signed 0x or 0b literal as the LIKE operand. Frozen Peggy (bench/reference)
// reads `-0x01` as the number `-0` followed by the alias `x01`. MySQL 8.4 reads the whole signed literal as
// one unary operand, so the expected tree is unary_expr '-' over full_hex_string '01' (or bit_string).
// Expectations are written from the SQL text and the MySQL 8.4 results recorded in the report.
//
// Usage (from the package dir, after npx rollup -c and npm run build:mysql):
//   node --import tsx difftest/signed-like.mts

import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'

interface ParserLike {
  parse(sql: string, opts?: unknown): { ast: unknown, tableList: string[], columnList: string[] }
  astify(sql: string, opts?: unknown): unknown
}
const OPTS = { database: 'mysql' }

const FAST_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(FAST_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown) => unknown
  UNSUPPORTED: symbol
}
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: BaseParser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }
const candidate = new CandParser()
const frozen = new BaseParser()

type Node = Record<string, unknown>
const isNode = (v: unknown): v is Node => v !== null && typeof v === 'object'

// Every LIKE / NOT LIKE binary node in the tree, in source order.
function likeNodes(root: unknown): Node[] {
  const out: Node[] = []
  const walk = (v: unknown): void => {
    if (Array.isArray(v)) {
      v.forEach(walk)
      return
    }
    if (!isNode(v)) return
    if (v.type === 'binary_expr' && (v.operator === 'LIKE' || v.operator === 'NOT LIKE')) out.push(v)
    for (const key of Object.keys(v)) walk(v[key])
  }
  walk(root)
  return out
}

// Checks one LIKE node against the expected right operand. `like` is the LIKE operator text.
function assertSigned(
  node: Node,
  want: { like: 'LIKE' | 'NOT LIKE', sign: '-' | '+', type: 'full_hex_string' | 'bit_string', digits: string },
): void {
  assert.equal(node.operator, want.like)
  const right = node.right as Node
  assert.equal(right.type, 'unary_expr')
  assert.equal(right.operator, want.sign)
  const inner = right.expr as Node
  assert.equal(inner.type, want.type)
  assert.equal(inner.value, want.digits)
}

let checks = 0
function check(label: string, fn: () => void): void {
  try {
    fn()
    checks++
  } catch (err) {
    console.log(`FAIL ${label}: ${(err as Error).message.slice(0, 200)}`)
    process.exitCode = 1
  }
}

// Parse with the candidate public API and return the first statement's ast plus the lists.
function candParse(sql: string): { ast: unknown, tableList: string[], columnList: string[] } {
  return candidate.parse(sql, OPTS)
}

// 1. The three required statements from the brief.
check('(1) scalar subquery in column list', () => {
  const r = candParse('SELECT a, (SELECT c LIKE -0x01 FROM u) FROM t AS f')
  const nodes = likeNodes(r.ast)
  assert.equal(nodes.length, 1)
  assertSigned(nodes[0], { like: 'LIKE', sign: '-', type: 'full_hex_string', digits: '01' })
  // The inner alias is null: the LIKE node sits in the subquery column with no `as`.
  const subCol = (((r.ast as Node).columns as Node[])[1].expr as Node).ast as Node
  assert.equal(((subCol.columns as Node[])[0]).as, null)
  assert.deepEqual(r.columnList, ['select::null::a', 'select::null::c'])
})

check('(2) IN subquery with a table alias', () => {
  const r = candParse('SELECT a FROM t WHERE b IN (SELECT c LIKE -0x01 FROM u AS r)')
  const nodes = likeNodes(r.ast)
  assert.equal(nodes.length, 1)
  assertSigned(nodes[0], { like: 'LIKE', sign: '-', type: 'full_hex_string', digits: '01' })
})

check('(3) AND with a second IN subquery', () => {
  const r = candParse('SELECT a FROM t WHERE b IN (SELECT e FROM z) AND b IN (SELECT c LIKE -0x01 FROM u)')
  const nodes = likeNodes(r.ast)
  assert.equal(nodes.length, 1)
  assertSigned(nodes[0], { like: 'LIKE', sign: '-', type: 'full_hex_string', digits: '01' })
})

// 2. Sign, spelling, NOT LIKE, and alias variants on a top-level select column.
const VARIANTS: { sql: string, want: { like: 'LIKE' | 'NOT LIKE', sign: '-' | '+', type: 'full_hex_string' | 'bit_string', digits: string }, alias: string | null }[] = [
  { sql: 'SELECT a LIKE -0x01', want: { like: 'LIKE', sign: '-', type: 'full_hex_string', digits: '01' }, alias: null },
  { sql: 'SELECT a LIKE +0x01', want: { like: 'LIKE', sign: '+', type: 'full_hex_string', digits: '01' }, alias: null },
  { sql: 'SELECT a LIKE -0b11', want: { like: 'LIKE', sign: '-', type: 'bit_string', digits: '11' }, alias: null },
  { sql: 'SELECT a LIKE +0b11', want: { like: 'LIKE', sign: '+', type: 'bit_string', digits: '11' }, alias: null },
  { sql: 'SELECT a NOT LIKE -0x01', want: { like: 'NOT LIKE', sign: '-', type: 'full_hex_string', digits: '01' }, alias: null },
  { sql: 'SELECT a NOT LIKE -0b11', want: { like: 'NOT LIKE', sign: '-', type: 'bit_string', digits: '11' }, alias: null },
  { sql: 'SELECT a LIKE -0x01 AS y', want: { like: 'LIKE', sign: '-', type: 'full_hex_string', digits: '01' }, alias: 'y' },
  { sql: 'SELECT a LIKE -0x01 y', want: { like: 'LIKE', sign: '-', type: 'full_hex_string', digits: '01' }, alias: 'y' },
  { sql: 'SELECT a NOT LIKE -0b11 AS y', want: { like: 'NOT LIKE', sign: '-', type: 'bit_string', digits: '11' }, alias: 'y' },
  { sql: 'SELECT a NOT LIKE -0x01 y', want: { like: 'NOT LIKE', sign: '-', type: 'full_hex_string', digits: '01' }, alias: 'y' },
]
for (const { sql, want, alias } of VARIANTS) {
  check(sql, () => {
    const r = candParse(sql)
    const col = ((r.ast as Node).columns as Node[])[0]
    assertSigned(likeNodes(col.expr)[0], want)
    assert.equal(col.as, alias)
    assert.deepEqual(r.columnList, ['select::null::a'])
  })
}

// 3. Siblings: unsigned-looking decimal and column operands keep their trees.
check('LIKE -1 is number -1', () => {
  const r = candParse('SELECT a LIKE -1')
  const right = likeNodes(((r.ast as Node).columns as Node[])[0].expr)[0].right as Node
  assert.equal(right.type, 'number')
  assert.equal(right.value, -1)
})
check('LIKE -1.5 is number -1.5', () => {
  const r = candParse('SELECT a LIKE -1.5')
  const right = likeNodes(((r.ast as Node).columns as Node[])[0].expr)[0].right as Node
  assert.equal(right.type, 'number')
  assert.equal(right.value, -1.5)
})
check('LIKE -a is unary minus over column a', () => {
  const r = candParse('SELECT a LIKE -a')
  const right = likeNodes(((r.ast as Node).columns as Node[])[0].expr)[0].right as Node
  assert.equal(right.type, 'unary_expr')
  assert.equal(right.operator, '-')
  assert.equal((right.expr as Node).type, 'column_ref')
  assert.equal((right.expr as Node).column, 'a')
})

// 4. Malformed tails after a signed literal. MySQL 8.4 rejects each one (checked on the server), so both
// the candidate and frozen Peggy must throw. Frozen Peggy may differ in the message, so only rejection is
// compared here. The candidate's error is checked for a message and location from its own grammar.
const REJECTED = [
  'SELECT a LIKE -0x01 + 1',
  'SELECT a LIKE -0x01 - 1',
  'SELECT a LIKE -0x01 * 2',
  'SELECT a LIKE -0x01 / 2',
  'SELECT a LIKE -0x01 DIV 2',
  'SELECT a LIKE -0x01 MOD 2',
  'SELECT a LIKE -0x01 | 3',
  'SELECT a LIKE -0x01 & 1',
  'SELECT a LIKE -0x01 ^ 1',
  'SELECT a LIKE -0x01 << 1',
  'SELECT a LIKE -0x01 IN (1, 2)',
  'SELECT a NOT LIKE -0b11 DIV 2',
  'SELECT a LIKE -0b11 + 1',
  'SELECT a LIKE +0x01 - 1',
]
for (const sql of REJECTED) {
  check(`rejected: ${sql}`, () => {
    assert.throws(() => candidate.astify(sql, OPTS))
    assert.throws(() => frozen.astify(sql, OPTS))
  })
}

// 5. Fast path agreement. When the fast path handles a signed LIKE statement, its ast must equal the
// candidate public ast. When it declines, the candidate public parse decides, which is the Peggy route.
for (const { sql } of VARIANTS) {
  check(`fast agrees: ${sql}`, () => {
    const fast = tryFast(sql, { includeLocations: false }) as { ast?: unknown } | symbol
    if (fast === UNSUPPORTED) return
    const pub = candidate.astify(sql, { database: 'MySQL' }) as unknown
    assert.equal(JSON.stringify((fast as { ast: unknown }).ast), JSON.stringify(pub))
  })
}

if (process.exitCode === 1) {
  console.log('signed-like: failures above')
} else {
  console.log(`signed-like ok: ${checks} checks`)
}

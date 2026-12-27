import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Behavior pins for the shared scanner capabilities (step 2a): ordinary comments as whitespace,
// digit-initial and quoted variables, and the `:=` assignment operator.
//
// Positive forms must route natively (proven with MYSQL_FAST_ONLY_TRAP against the release build)
// and produce the AST the Peggy-only build produces. Negative forms — an unterminated block
// comment, SEL/**/ECT, `1--2`, a bare `@`, a `/*+` outside a verb slot, and a version comment
// `/*! ... */` (whose body participates in the AST, so the fast scanner still declines it) — must
// agree with Peggy on thrown-vs-not, message and position. The Peggy build is the reference.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

// Accept-vs-accept (deep equality) and throw-vs-throw (message and offset), for both APIs.
function assertMatchesPeggy(sql: string): void {
  type Outcome = { value?: unknown, error?: unknown }
  const run = (fn: () => unknown): Outcome => {
    try { return { value: fn() } } catch (error) { return { error } }
  }
  for (const [cand, ref] of [
    [run(() => parser.astify(sql, opts)), run(() => peggy.astify(sql, opts))],
    [run(() => parser.parse(sql, opts)), run(() => peggy.parse(sql, opts))],
  ] as const) {
    if (cand.error !== undefined || ref.error !== undefined) {
      assert.deepStrictEqual(errorShape(cand.error), errorShape(ref.error), sql)
    } else {
      assert.deepStrictEqual(cand.value, ref.value, sql)
    }
  }
}

const COMMENT_CASES = [
  'SELECT /* c */ 1',
  'SELECT 1 /* c */',
  'SELECT a /* c */ + /* d */ b FROM t /* e */ WHERE /* f */ a = 1 GROUP BY /* g */ a HAVING /* h */ 1 ORDER BY /* i */ a LIMIT /* j */ 1',
  'SELECT * FROM /* x */ t /* y */ JOIN /* z */ u ON t.a = u.a',
  'SELECT (1 /* c */ + /* d */ 2)',
  'SELECT -- c\n1',
  'SELECT 1 -- c\n',
  'SELECT # c\n1',
  'SELECT 1 #c',
  'SELECT 1 --',
  'SELECT 1 #',
  '/*a*/SELECT 1',
  'SELECT 1 /* c */ /* d */ /* e */',
  'INSERT INTO t VALUES (1 /* c */, 2)',
  'INSERT INTO t VALUES /* c */ (1), (/* d */ 2)',
  'INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE /*+ QB_NAME(x) */ id = 2',
  'UPDATE t /* c */ SET a = /* d */ 1 WHERE b = /* e */ 2',
  'DELETE FROM t WHERE a = /* c */ 1',
  'SELECT 1 /* c */ FOR UPDATE',
  'WITH /* c */ x AS (SELECT /* d */ 1) SELECT /* e */ 1 FROM x',
  "SELECT '/* c */', \"-- x\", `#y` FROM t",
  'SELECT `a/*b*/` FROM t',
]

const VAR_CASES = [
  'SELECT @1',
  'SELECT @1 + 1',
  'SELECT -@1',
  'SELECT @1 COLLATE utf8mb4_bin',
  'SELECT 1 WHERE @1 = 1',
  'SELECT CASE WHEN @1 THEN 1 END',
  'SELECT CONCAT(@1, a) FROM t',
  'SELECT a FROM t ORDER BY @1',
  'UPDATE t SET a = @1',
  'INSERT INTO t (a) VALUES (@1)',
  'SELECT @01, @1.5, @1x',
  'SELECT @@1',
  "SELECT @'x'",
  'SELECT @`x`',
  'SELECT @"x"',
  "SELECT @@'x'",
  "SELECT @'a''b'",
  'SELECT @a.1, @a.',
  'SELECT @@version_comment',
  'SELECT @1 /* c */ + 1',
  'SELECT 1 INTO @1',
]

const ASSIGN_CASES = [
  'SELECT @var := name COLLATE utf8_bin FROM users',
  'SELECT @a := 1',
  'SELECT @a := 1 AS v',
  'SELECT @a := @b + 1',
  'SELECT (@a := 1)',
  'SELECT (@a := 1) + 2',
  'SELECT @a := 1 = 2',
  'SELECT @a := 1, @b := 2',
  'SELECT @@a := 1',
  'SELECT @1 := 2',
  'SELECT a := 1',
  'SELECT a.b := 1',
  'SELECT 1 := 2',
]

const STILL_REJECTED = [
  'SEL/**/ECT 1',
  'SELECT 1 /* unterminated',
  'SELECT 1 /*',
  'SELECT 1 /* c',
  'SELECT 1 /* unterminated\n-- c',
  'SELECT @',
  'SELECT @@a.',
  'SELECT @@a..b',
  'SELECT @a := @b := 1',
  'SELECT 1 WHERE @a := 1',
  'INSERT INTO t VALUES (@1 := 2)',
  'UPDATE t SET a := 1',
]

test('ordinary comment placements agree with the Peggy build', () => {
  for (const sql of COMMENT_CASES) assertMatchesPeggy(sql)
})

test('digit-initial, quoted and dotted variables agree with the Peggy build', () => {
  for (const sql of VAR_CASES) assertMatchesPeggy(sql)
})

test('assignment with := agrees with the Peggy build', () => {
  for (const sql of ASSIGN_CASES) assertMatchesPeggy(sql)
})

test('rejected comment and variable forms stay rejected with the same message and position', () => {
  for (const sql of STILL_REJECTED) {
    assert.throws(() => parser.astify(sql, opts), undefined, sql)
    assert.throws(() => parser.parse(sql, opts), undefined, sql)
    assertMatchesPeggy(sql)
  }
})

test('an unterminated block comment reports the Peggy position, and /**/ and #-EOF are whitespace', () => {
  const shapes = [
    ['SELECT 1 /* unterminated', 24],
    ['SELECT 1 /*', 11],
    ['SELECT 1 /* c', 13],
  ] as const
  for (const [sql, offset] of shapes) {
    let thrown: unknown
    try { parser.astify(sql, opts) } catch (e) { thrown = e }
    assert.ok(thrown, sql)
    assert.equal((thrown as { location?: { start?: { offset?: number } } }).location?.start?.offset, offset, sql)
    let peg: unknown
    try { peggy.astify(sql, opts) } catch (e) { peg = e }
    assert.deepStrictEqual(errorShape(thrown), errorShape(peg), sql)
  }
  assertMatchesPeggy('SELECT /**/ 1')
  assertMatchesPeggy('SELECT 1 #')
})

test('a `--` without a following space stays subtraction, and SEL/**/ECT is not SELECT', () => {
  const ast = parser.astify('SELECT 1--2', opts) as { columns: Array<{ expr: Record<string, unknown> }> }
  const expr = ast.columns[0].expr
  assert.equal(expr.type, 'binary_expr')
  assert.equal(expr.operator, '-')
  assert.deepStrictEqual(expr.right, { type: 'number', value: -2 })
  const ast2 = parser.astify('SELECT 1 --comment', opts) as { columns: Array<{ expr: Record<string, unknown> }> }
  assert.equal(ast2.columns[0].expr.type, 'binary_expr')
  assert.throws(() => parser.astify('SEL/**/ECT 1', opts))
})

test('a hint comment outside a verb slot is dropped from the AST, and inside the slot it is kept', () => {
  const outside = parser.astify('SELECT DISTINCT /*+ QB_NAME(x) */ id FROM t', opts) as Record<string, unknown>
  assert.equal('optimizer_hints' in outside, false)
  const inside = parser.astify('SELECT /*+ QB_NAME(x) */ 1', opts) as { optimizer_hints: unknown[] }
  assert.deepEqual(inside.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'x' }])
  const two = parser.astify('SELECT /*+ QB_NAME(w) */ /*+ QB_NAME(v) */ 1', opts) as { optimizer_hints: unknown[] }
  assert.deepEqual(two.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'w' }])
  const after = parser.astify('SELECT 1 /*+ QB_NAME(x) */', opts) as Record<string, unknown>
  assert.equal('optimizer_hints' in after, false)
})

test('version comments expand through the shared pre-pass, distinct from ordinary comments', () => {
  for (const sql of [
    'SELECT /*!80000 1 */',
    'SELECT 1 /*!80000 + 1 */',
    'SELECT /*!80412 1 */ 2',
    'SELECT /*!SQL_NO_CACHE*/ 1 FROM vc_t',
    'SELECT a FROM vc_t /*!80000 WHERE a = 1 */',
  ]) assertMatchesPeggy(sql)
  const expanded = parser.astify('SELECT 1 /*!80000 + 1 */', opts) as { columns: Array<{ expr: { type: string } }> }
  assert.equal(expanded.columns[0].expr.type, 'binary_expr')
})

test('var nodes carry the per-form quoted key exactly as Peggy emits it', () => {
  const first = (sql: string) => (parser.astify(sql, opts) as { columns: Array<{ expr: Record<string, unknown> }> }).columns[0].expr
  const numeric = first('SELECT @1')
  assert.equal(numeric.type, 'var')
  assert.equal('quoted' in numeric, true)
  assert.equal(numeric.quoted, null)
  const ident = first('SELECT @a')
  assert.equal('quoted' in ident, false)
  const quoted = first("SELECT @'x'")
  assert.equal(quoted.quoted, "'")
  assert.equal(quoted.name, 'x')
  const dotted = first('SELECT @a.1')
  assert.deepEqual(dotted.members, ['1'])
  assert.equal('quoted' in dotted, false)
  const numericRun = first('SELECT @1.5')
  assert.equal(numericRun.name, '1.5')
  assert.deepEqual(numericRun.members, [])
})

test('the select-item assign node matches Peggy, with parentheses on the primary form', () => {
  const item = (sql: string) => (parser.astify(sql, opts) as { columns: Array<{ expr: Record<string, unknown> }> }).columns[0].expr
  const plain = item('SELECT @a := 1')
  assert.equal(plain.type, 'assign')
  assert.equal(plain.symbol, ':=')
  assert.equal('parentheses' in plain, false)
  assert.deepEqual(plain.left, { type: 'var', name: 'a', members: [], prefix: '@' })
  const paren = item('SELECT (@a := 1)')
  assert.equal(paren.parentheses, true)
  const word = item('SELECT a := 1')
  assert.deepEqual(word.left, { type: 'var', name: 'a', members: [], prefix: null })
})

// Native-routing proof: the release build with the Peggy trap armed must not fall back for any
// ordinary-comment, digit/quoted-variable or `:=` case that the fast path now owns.
test('ordinary comments, digit variables and := route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const native = [...COMMENT_CASES, ...VAR_CASES, ...ASSIGN_CASES, 'SELECT 1 /* c */']
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const sqls = JSON.parse(process.env.FAST_SQLS);
    const bad = [];
    for (const sql of sqls) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); } catch (e) { if (e.name === 'FastOnlyTrap') bad.push(api + ' ' + sql + ' (' + e.reason + '@' + e.pos + ')'); else throw e; }
      }
    }
    if (bad.length) { console.log(bad.join('\\n')); process.exitCode = 1; } else console.log('all-fast');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname, FAST_SQLS: JSON.stringify(native) },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /all-fast/)
})

// Version comments (`/*!NNNNN ... */`) are expanded by the shared pre-pass (src/version-comments.js,
// inlined into the grammar by scripts/grammar.js), so an expanded statement routes natively, while
// an expansion that stops early on an unterminated `/*!` leaves the text and the scanner still
// declines to the grammar.
test('version comments route natively after expansion; unterminated ones still reach Peggy', () => {
  const native = [
    'SELECT /*!80000 1 */',
    'SELECT 1 /*!80000 + 1 */',
    'SELECT /*!SQL_NO_CACHE*/ 1 FROM vc_t',
    'SELECT a FROM vc_t /*!80000 WHERE a = 1 */',
    '/*!80000 SELECT 1 */',
  ]
  const declined = [
    'SELECT /*!',
    'SELECT /*!80000 1',
    'SELECT /*!80000 1 -- x */',
  ]
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    let traps = 0;
    for (const sql of JSON.parse(process.env.FAST_DECLINED)) {
      try { p.astify(sql, { database: 'MySQL' }); } catch (e) { if (e.name === 'FastOnlyTrap') traps++; else throw e; }
    }
    for (const sql of JSON.parse(process.env.FAST_NATIVE)) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); } catch (e) { if (e.name !== 'FastOnlyTrap') throw e; else traps++; }
      }
    }
    console.log('traps ' + traps + '/' + (JSON.parse(process.env.FAST_DECLINED).length));
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname, FAST_NATIVE: JSON.stringify(native), FAST_DECLINED: JSON.stringify(declined) },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, new RegExp(`traps ${declined.length}/${declined.length}`))
})

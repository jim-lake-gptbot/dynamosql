import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-A A2: bare CURRENT_USER (scalar_func without parentheses) and bare DEFAULT in an
// expression (primary's `'DEFAULT'i !ident_part`, the SET-list right side) join the fast path.
// Both mirror one narrow grammar alternative each; every other reserved word keeps declining at
// parseWordPrimary's RESERVED_WORDS check, and the unpinned forms (DEFAULT DEFAULT, reserved
// alias) decline so Peggy still produces the exact error.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

// Accept-vs-accept and throw-vs-throw with the same message and position, for both APIs.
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

const POSITIVES: Array<{ sql: string, tl?: string[], cl?: string[] }> = [
  {
    sql: "SELECT CURRENT_USER LIKE '%@%' AS bare_user_test",
    tl: [],
    cl: [],
  },
  {
    sql: 'SELECT CURRENT_USER IS NOT NULL AS bare_user_not_null',
    tl: [],
    cl: [],
  },
  {
    sql: 'SELECT LENGTH(CURRENT_USER) > 0 AS bare_user_length',
    tl: [],
    cl: [],
  },
  {
    // CURRENT_USER() keeps the empty-paren call node; the bare form uses origin naming.
    sql: 'SELECT CURRENT_USER(), CURRENT_USER AS u',
    tl: [],
    cl: [],
  },
  {
    sql: 'SELECT CURRENT_TIMESTAMP COLLATE utf8_bin AS c, CURRENT_USER COLLATE utf8_bin AS u',
    tl: [],
    cl: [],
  },
  {
    sql: 'UPDATE t SET name = DEFAULT WHERE id = 1',
    tl: ['update::null::t'],
    cl: ['select::null::id', 'update::null::name'],
  },
  {
    sql: 'UPDATE t SET a = 100, b = DEFAULT WHERE id = 1',
    tl: ['update::null::t'],
    cl: ['select::null::id', 'update::null::a', 'update::null::b'],
  },
  {
    sql: 'UPDATE db.t SET v = 10, twice = DEFAULT, updated = DEFAULT WHERE id = 51003',
    tl: ['update::db::t'],
    cl: ['select::null::id', 'update::null::v', 'update::null::twice', 'update::null::updated'],
  },
  {
    sql: 'INSERT INTO t SET id = 20, a = DEFAULT',
    tl: ['insert::null::t'],
    cl: ['insert::t::(.*)'],
  },
  {
    sql: 'INSERT INTO t VALUES (1) ON DUPLICATE KEY UPDATE a = DEFAULT',
    tl: ['insert::null::t'],
    cl: ['insert::t::(.*)'],
  },
  {
    // REPLACE reports the insert prefix in tableList and columnList.
    sql: 'REPLACE INTO t SET id = 1, name = DEFAULT',
    tl: ['insert::null::t'],
    cl: ['insert::t::(.*)'],
  },
  {
    sql: 'SELECT a FROM t WHERE b = DEFAULT',
    tl: ['select::null::t'],
    cl: ['select::null::a', 'select::null::b'],
  },
]

for (const pin of POSITIVES) {
  test(`bare DEFAULT / CURRENT_USER: ${pin.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    if (pin.tl !== undefined) assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    if (pin.cl !== undefined) assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

// The bare origin node has exactly {type,value}; a trailing COLLATE lands on it as a direct key.
test('bare DEFAULT builds the origin node with the input spelling uppercased to default', () => {
  const ast = parser.astify('SELECT DEFAULT', opts) as unknown as {
    columns: Array<{ expr: Record<string, unknown> }>
  }
  assert.deepStrictEqual(ast.columns[0].expr, { type: 'origin', value: 'default' })
  const withCollate = parser.astify('SELECT DEFAULT COLLATE utf8_bin AS c', opts) as unknown as {
    columns: Array<{ expr: Record<string, unknown> }>
  }
  assert.deepStrictEqual(withCollate.columns[0].expr.collate, {
    type: 'collate', keyword: 'collate', collate: { name: 'utf8_bin', symbol: null },
  })
  assert.equal('args' in (withCollate.columns[0].expr as Record<string, unknown>), false)
})

test('bare CURRENT_USER keeps the origin name node and no args key', () => {
  const ast = parser.astify('SELECT CURRENT_USER AS u', opts) as unknown as {
    columns: Array<{ expr: Record<string, unknown> }>
  }
  assert.deepStrictEqual(ast.columns[0].expr, {
    type: 'function', name: { name: [{ type: 'origin', value: 'CURRENT_USER' }] }, over: null,
  })
  assert.equal('args' in (ast.columns[0].expr as Record<string, unknown>), false)
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('A2 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify(POSITIVES.map(pin => pin.sql))}) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); }
        catch (e) { bad.push(api + ' ' + sql + ' (' + e.name + ' ' + (e.reason ?? '') + ')'); }
      }
    }
    if (bad.length) { console.log('NOT-NATIVE\\n' + bad.join('\\n')); process.exit(3); }
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

// Near-miss rejected forms: the fast path declines and Peggy raises the syntax error. The spec
// pins the decline reason and Peggy's exact message and position through the release build.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SELECT DEFAULT DEFAULT', reason: 'trailing-token' },
  { sql: 'UPDATE t SET a = DEFAULT DEFAULT WHERE id = 1', reason: 'trailing-token' },
  { sql: 'SELECT DEFAULT AS default', reason: 'reserved-alias' },
  { sql: 'SELECT CURRENT_USER AS CURRENT_TIMESTAMP', reason: 'reserved-alias' },
  // CURRENT_USER(x) is accepted by Peggy but not modeled natively: it stays a decline.
  { sql: 'SELECT CURRENT_USER(1)', reason: 'function' },
]

test('A2 near-miss forms decline to Peggy with the pinned reason', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const lines = [];
    for (const sql of ${JSON.stringify(DECLINES.map(d => d.sql))}) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); lines.push(api + ' fast'); }
        catch (e) { lines.push(api + ' ' + (e.name === 'FastOnlyTrap' ? e.reason : 'THROW:' + e.name)); }
      }
    }
    console.log(lines.join('\\n'));
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  const lines = out.trim().split('\n')
  assert.equal(lines.length, DECLINES.length * 2)
  DECLINES.forEach((d, i) => {
    assert.equal(lines[i * 2], 'astify ' + d.reason, d.sql)
    assert.equal(lines[i * 2 + 1], 'parse ' + d.reason, d.sql)
  })
})

for (const d of DECLINES) {
  test(`A2 decline form keeps Peggy's result or error: ${d.sql}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

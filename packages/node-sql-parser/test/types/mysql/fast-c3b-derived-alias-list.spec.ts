import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-C3b B1/B2 (values-alias-list, derived-alias-list-join): the column alias list of a
// parenthesized VALUES source `(VALUES ROW(1)) v (a)` and of a LATERAL derived JOIN operand
// `JOIN LATERAL (SELECT a AS m FROM vv) x (m) ON TRUE`. table_base's derived action attaches the
// list only when an alias is present (`if (alias && cols) result.column_aliases = cols[3]`), and
// the list takes plain ident_list names. The names never rewrite the inner columns, so the lists
// are the no-list ones plus the `column_aliases` key; the alias list on a VALUES source carries no
// tables at all. MySQL 8.4 accepts every pinned positive (zz_parser_chk session 2026-12-28).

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

interface Pin {
  sql: string
  tl: string[]
  cl: string[]
}

const PINS: Pin[] = [
  { sql: 'SELECT * FROM (VALUES ROW(1)) v (a)', tl: [], cl: ['select::null::(.*)'] },
  { sql: 'SELECT * FROM (VALUES ROW(1), ROW(2)) v (a, b) WHERE a > 1', tl: [], cl: ['select::null::(.*)', 'select::null::a'] },
  { sql: 'SELECT * FROM uu JOIN LATERAL (SELECT a AS m FROM vv) x (m) ON TRUE', tl: ['select::null::vv', 'select::null::uu'], cl: ['select::null::(.*)', 'select::null::a'] },
  { sql: 'SELECT m FROM uu JOIN LATERAL (SELECT a AS m FROM vv) x (m) ON TRUE', tl: ['select::null::vv', 'select::null::uu'], cl: ['select::null::m', 'select::null::a'] },
]

for (const pin of PINS) {
  test(`derived alias list: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
    const a = parser.astify(pin.sql, opts) as { tableList?: string[] }
    assert.equal(a.tableList, undefined, pin.sql)
  })
}

// The list lands on the item the grammar builds: `column_aliases` after `as` (and after `prefix`
// for a LATERAL operand), with the names as typed.
test('alias-list keys keep the grammar placement', () => {
  const ast = parser.astify('SELECT * FROM (VALUES ROW(1)) v (a)', opts) as unknown as {
    from: Array<{ expr: { type: string, parentheses?: boolean }, as: string, column_aliases: string[] }>
  }
  assert.equal(ast.from[0].expr.type, 'values')
  assert.equal(ast.from[0].expr.parentheses, true)
  assert.deepStrictEqual(ast.from[0].column_aliases, ['a'])
  const lat = parser.astify('SELECT * FROM uu JOIN LATERAL (SELECT a AS m FROM vv) x (m) ON TRUE', opts) as unknown as {
    from: Array<{ prefix?: string, as: string, column_aliases?: string[], join?: string }>
  }
  assert.equal(lat.from[1].prefix, 'LATERAL')
  assert.deepStrictEqual(lat.from[1].column_aliases, ['m'])
  assert.equal(lat.from[1].join, 'INNER JOIN')
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('B1/B2 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify(PINS.map(pin => pin.sql))}) {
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

// Pinned declines: the VALUES list needs an alias (the grammar drops the aliasless list, which is
// unpinned); a reserved word inside the list keeps its decline; a VALUES body as a LATERAL join
// operand stays unmodeled.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SELECT * FROM (VALUES ROW(1)) (a)', reason: 'values-alias-list' },
  { sql: 'SELECT * FROM (VALUES ROW(1)) v (SELECT)', reason: 'values-alias-name' },
  { sql: 'SELECT * FROM uu JOIN LATERAL (SELECT 1) x (SELECT) ON TRUE', reason: 'derived-alias-name' },
  { sql: 'SELECT * FROM uu JOIN LATERAL (VALUES ROW(1)) x (m) ON TRUE', reason: 'derived-alias-list' },
]

test('B1/B2 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B1/B2 decline form keeps Peggy's result or error: ${d.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

// Malformed variants keep the error parity through the fallback.
test('B1/B2 malformed forms throw Peggy errors', () => {
  assertMatchesPeggy('SELECT * FROM (VALUES ROW(1)) v (a')
  assertMatchesPeggy('SELECT * FROM uu JOIN LATERAL (SELECT 1) x (m')
})

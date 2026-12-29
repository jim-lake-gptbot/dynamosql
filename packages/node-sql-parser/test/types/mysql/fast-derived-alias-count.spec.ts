import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-B B4 (derived-alias-count, 4 corpus ids): a derived table's column alias list no
// longer has to match the inner select's column count. table_base reads the list through a plain
// ident_list and keeps it as typed, so a mismatch — MySQL error 1353 — is something Peggy accepts
// and the fast path now reproduces. All four corpus statements are MySQL-rejected near-misses;
// they stay spec-only (never .sql fixtures). The duplicate-name and star inner-list declines are
// kept as pinned declines. Corpus repros: select/derived_table_alias_list_error.sql#4-7.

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
  {
    // derived_table_alias_list_error.sql#4: fewer names than columns.
    sql: 'SELECT * FROM (SELECT 1, 2) AS bounds(lo)',
    tl: [],
    cl: ['select::null::(.*)'],
  },
  {
    // derived_table_alias_list_error.sql#5 reduced: more names than columns.
    sql: 'SELECT * FROM (SELECT id FROM t) AS s(a, b)',
    tl: ['select::null::t'],
    cl: ['select::null::(.*)', 'select::null::id'],
  },
  {
    // derived_table_alias_list_error.sql#6.
    sql: 'SELECT * FROM (SELECT 1, 2) AS bounds(lo, hi, extra)',
    tl: [],
    cl: ['select::null::(.*)'],
  },
  {
    // derived_table_alias_list_error.sql#7.
    sql: 'SELECT s.a FROM (SELECT id, c FROM t) AS s(a, b, c)',
    tl: ['select::null::t'],
    cl: ['select::s::a', 'select::null::id', 'select::null::c'],
  },
  {
    // A mismatched list on a JOIN operand is modeled the same way.
    sql: 'SELECT x FROM ta JOIN (SELECT 1, 2) AS d(x) ON 1',
    tl: ['select::null::ta'],
    cl: ['select::null::x'],
  },
  {
    // The matching-count form keeps working (no behavior change).
    sql: 'SELECT d.x FROM (SELECT 1 AS y FROM t) AS d(x)',
    tl: ['select::null::t'],
    cl: ['select::d::x'],
  },
]

for (const pin of PINS) {
  test(`derived alias list without a count check: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

// The list is stored verbatim under column_aliases, in input spelling.
test('column_aliases keeps the names as typed', () => {
  const ast = parser.astify('SELECT * FROM (SELECT 1, 2) AS bounds(lo)', opts) as unknown as {
    from: Array<{ column_aliases: string[] }>
  }
  assert.deepStrictEqual(ast.from[0].column_aliases, ['lo'])
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('B4 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: duplicate alias names (MySQL 1060 territory, Peggy accepts) and a star inner
// list keep declining.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SELECT * FROM (SELECT 1, 2) AS s(a, a)', reason: 'derived-alias-duplicate' },
  { sql: 'SELECT * FROM (SELECT 1, 2) AS s(a, A)', reason: 'derived-alias-duplicate' },
  { sql: 'SELECT * FROM (SELECT *) AS s(a)', reason: 'derived-alias-list-star' },
  { sql: 'SELECT * FROM (SELECT 1, 2) AS s(1)', reason: 'derived-alias-name' },
]

test('B4 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B4 decline form keeps Peggy's result or error: ${d.sql}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

// MySQL verdicts recorded for the report (informational, not asserted here):
//   SELECT * FROM (SELECT 1, 2) AS bounds(lo)                  -> ERROR 1353
//   SELECT * FROM (SELECT id FROM t) AS s(a, b)                -> ERROR 1353
//   SELECT * FROM (SELECT 1, 2) AS bounds(lo, hi, extra)       -> ERROR 1353
//   SELECT s.a FROM (SELECT id, c FROM t) AS s(a, b, c)        -> ERROR 1353

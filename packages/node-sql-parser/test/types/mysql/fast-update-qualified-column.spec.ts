import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-C1 (column-shape, 2 corpus ids): the UPDATE route now accepts the four-part column
// entries a db-qualified column_ref produces (`select::db::table::column`, grammar column_ref's
// three-name form). The entry passes when the db segment cannot be an alias key: the grammar's
// rewrite touches columnInfo[1], and a db that collides with a from name would be rewritten, so
// the route declines it. The SET target keeps the db only in the AST (`update::table::column`
// entries drop it, as the grammar's update_stmt action does). The DELETE route's same-shape
// guard still declines (no corpus id there). Corpus repros:
// raw_only/atomic_update_raw_only.sql#55, update/update_scalar_subquery.sql#16. MySQL 8.4 accepts
// every pinned positive.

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
    sql: "UPDATE _dynamodb.foo SET other = _dynamodb.foo.other + 1 WHERE id = 'ra_two'",
    tl: ['update::_dynamodb::foo'],
    cl: ['select::_dynamodb::foo::other', 'select::null::id', 'update::null::other'],
  },
  {
    sql: 'UPDATE upd_sub.m1 JOIN upd_sub.m3 ON upd_sub.m1.id = upd_sub.m3.id SET upd_sub.m1.v = (SELECT SUM(v) FROM upd_sub.m2) + upd_sub.m3.v',
    tl: ['select::upd_sub::m2', 'update::upd_sub::m1', 'select::upd_sub::m3'],
    cl: ['select::upd_sub::m1::id', 'select::upd_sub::m3::id', 'select::null::v', 'select::upd_sub::m3::v', 'update::m1::v'],
  },
  {
    sql: 'UPDATE t SET v = db.t.c + 1 WHERE db.t.k = 2',
    tl: ['update::null::t'],
    cl: ['select::db::t::c', 'select::db::t::k', 'update::null::v'],
  },
  {
    sql: 'UPDATE db.t SET db.t.c = db.t.d',
    tl: ['update::db::t'],
    cl: ['select::db::t::d', 'update::t::c'],
  },
  {
    // The alias map registers the table's own name too, so `db` stays a database name here; the
    // four-part entry's second segment (the table) is not rewritten.
    sql: 'UPDATE t a SET a.v = db.a.c',
    tl: ['update::null::t'],
    cl: ['select::db::a::c', 'update::t::v'],
  },
]

for (const pin of PINS) {
  test(`db-qualified column in UPDATE: ${pin.sql.slice(0, 62)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

// The AST keeps the db-qualified SET target as { column, value, db, table }.
test('db-qualified SET target keeps db, table and column in the AST', () => {
  const ast = parser.astify('UPDATE db.t SET db.t.c = db.t.d', opts) as unknown as {
    set: Array<{ column: string, db: string | null, table: string | null, value: Record<string, unknown> }>
  }
  assert.equal(ast.set[0].column, 'c')
  assert.equal(ast.set[0].db, 'db')
  assert.equal(ast.set[0].table, 't')
  assert.equal(ast.set[0].value.type, 'column_ref')
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('C1 qualified-column UPDATE positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines. A four-part entry whose db segment is a from name collides with the alias
// rewrite and declines. The DELETE route keeps its three-part-only guard.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'UPDATE t SET x = t.t.c', reason: 'qualified-column' },
  { sql: 'UPDATE t a SET x = a.t.c', reason: 'qualified-column' },
  { sql: 'DELETE FROM t WHERE db.t.a = 1', reason: 'column-shape' },
]

test('C1 qualified-column near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`C1 decline form keeps Peggy's result or error: ${d.sql}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

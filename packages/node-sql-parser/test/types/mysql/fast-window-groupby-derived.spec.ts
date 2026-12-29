import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-B B1 (window, 4 corpus ids): a WINDOW clause on a GROUP BY select and inside a
// derived body, and an OVER reference its select's WINDOW clause does not define, join the fast
// path. select_stmt_nake models the clause context-free (an `OVER name` node keeps the name as
// written whether or not it is defined, and the clause attaches to any query block), so no
// reference cross-check is needed; the old windowReferencesMatch gate declined shapes Peggy
// accepts. Corpus repros: select/window_named.sql#14-16 and select/window_named_error.sql#4.
// MySQL 8.4 accepts #14-16; it rejects the undefined-reference shape (`Window name 'missing' is
// not defined`) while Peggy accepts it, so that pin targets Peggy parity and stays spec-only.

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

// Ground truth from the Peggy build.
const PINS: Pin[] = [
  {
    // window_named.sql#14 reduced: WINDOW after GROUP BY at the top level.
    sql: 'SELECT grp, SUM(SUM(v)) OVER w AS t FROM wn_t GROUP BY grp WINDOW w AS (ORDER BY grp) ORDER BY grp',
    tl: ['select::null::wn_t'],
    cl: ['select::null::grp', 'select::null::v'],
  },
  {
    // window_named.sql#15 reduced: WINDOW clause inside a derived body.
    sql: 'SELECT d.id, d.s FROM (SELECT id, SUM(v) OVER w AS s FROM wn_t WINDOW w AS (ORDER BY id)) AS d ORDER BY d.id',
    tl: ['select::null::wn_t'],
    cl: ['select::d::id', 'select::d::s', 'select::null::id', 'select::null::v'],
  },
  {
    // window_named.sql#16: scalar subquery, derived body, and a UNION-derived FROM item under it.
    sql: 'SELECT id, (SELECT MAX(x.s) FROM (SELECT SUM(v) OVER w AS s FROM (SELECT 1 AS id, 10 AS v UNION ALL SELECT 2, 20) AS a WINDOW w AS (ORDER BY id)) AS x) AS m FROM wn_t ORDER BY id',
    tl: ['select::null::wn_t'],
    cl: ['select::null::id', 'select::x::s', 'select::null::v'],
  },
  {
    // window_named_error.sql#4 reduced: the reference has no definition. MySQL rejects this;
    // Peggy accepts, and the fast path matches Peggy. Spec-only (never a .sql fixture).
    sql: 'SELECT id, SUM(v) OVER missing AS s FROM wne_t ORDER BY id',
    tl: ['select::null::wne_t'],
    cl: ['select::null::id', 'select::null::v'],
  },
  {
    // A nested select's OVER no longer poisons the outer reference scan (the scan is gone).
    sql: "SELECT id, SUM(v) OVER w FROM t WHERE v IN (SELECT SUM(v) OVER w FROM t2) WINDOW w AS (ORDER BY id)",
    tl: ['select::null::t2', 'select::null::t'],
    cl: ['select::null::id', 'select::null::v'],
  },
  {
    // GROUP BY + HAVING + WINDOW in grammar order, with a frame in the clause.
    sql: 'SELECT grp, SUM(v) OVER w AS s, COUNT(*) c FROM t GROUP BY grp HAVING COUNT(*) > 1 WINDOW w AS (PARTITION BY grp ORDER BY COUNT(*) ROWS BETWEEN 1 PRECEDING AND CURRENT ROW)',
    tl: ['select::null::t'],
    cl: ['select::null::grp', 'select::null::v'],
  },
  {
    // Base name inside OVER (...) that the clause does not define (context-free, like Peggy).
    sql: 'SELECT SUM(v) OVER (u ORDER BY id) AS s FROM t WINDOW w AS (ORDER BY id)',
    tl: ['select::null::t'],
    cl: ['select::null::v', 'select::null::id'],
  },
]

for (const pin of PINS) {
  test(`WINDOW clause forms: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

// The derived body keeps the window clause node with the input-spelling name and the spec shape.
test('derived body WINDOW clause builds the same window node as the top level', () => {
  const ast = parser.astify('SELECT d.id FROM (SELECT id, SUM(v) OVER w AS s FROM t WINDOW w AS (ORDER BY id)) AS d', opts) as unknown as {
    from: Array<{ expr: { ast: { window: Record<string, unknown> } } }>
  }
  const clause = ast.from[0].expr.ast.window
  assert.equal(clause.keyword, 'window')
  assert.equal(clause.type, 'window')
  const expr = clause.expr as Array<{ name: string, as_window_specification: Record<string, unknown> }>
  assert.equal(expr[0].name, 'w')
  assert.deepEqual(expr[0].as_window_specification, {
    window_specification: {
      name: null, partitionby: null,
      orderby: [{ expr: { type: 'column_ref', table: null, column: 'id', collate: null }, type: null }],
      window_frame_clause: null,
    },
    parentheses: true,
  })
})

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('B1 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: window-adjacent forms the fast path still does not model. Each stays on
// Peggy, and the trap reason is fixed.
const DECLINES: Array<{ sql: string, reason: string }> = [
  // A WINDOW clause on a UNION branch is not modeled yet.
  { sql: 'SELECT * FROM users WINDOW w AS (ORDER BY id) UNION SELECT * FROM users', reason: 'window' },
  // A repeated window name: not modeled, and Peggy accepts it.
  { sql: 'SELECT ROW_NUMBER() OVER w FROM users WINDOW w AS (ORDER BY id), w AS (ORDER BY id)', reason: 'window' },
  // A string literal in the clause key list would reorder columnList entries.
  { sql: "SELECT * FROM t WINDOW w AS (PARTITION BY 'x')", reason: 'window' },
  // A quoted window name keeps declining (windowNameToken takes plain words only).
  { sql: 'SELECT SUM(v) OVER `w` FROM t WINDOW `w` AS (ORDER BY id)', reason: 'window' },
  // A WINDOW clause on a later union branch.
  { sql: 'SELECT id FROM t UNION ALL SELECT SUM(v) OVER w FROM t2 WINDOW w AS (ORDER BY v)', reason: 'window' },
]

test('B1 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B1 decline form keeps Peggy's result or error: ${d.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

// Malformed window shapes stay on Peggy's error route with its exact message and position.
for (const sql of [
  'SELECT ROW_NUMBER() OVER w FROM t WINDOW w AS',
  'SELECT ROW_NUMBER() OVER FROM t',
  'SELECT ROW_NUMBER() OVER (ORDER BY id ROWS 1) FROM t',
]) {
  test(`B1 malformed window form keeps Peggy's error: ${sql}`, () => {
    assertMatchesPeggy(sql)
  })
}

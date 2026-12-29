import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-B B2 (union-derived, 1 corpus id): a UNION chain branch with a derived table joins
// the fast path. Peggy collects each select_stmt_nake's tables when that branch's action runs, so
// the chain's tableList is branch-order, each branch derived-first internally (chainTableList in
// select.ts); the old single collectTables over all FROM items hoisted a later branch's derived
// name over an earlier branch's plain one, so the shape declined. Corpus repro:
// join/join_union.sql#12 (two derived RIGHT JOIN derived branches). All pinned shapes are
// accepted by MySQL 8.4.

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
    // join_union.sql#12: derived RIGHT JOIN derived in both branches.
    sql: 'SELECT d.id FROM (SELECT id FROM ta) AS d RIGHT JOIN (SELECT id FROM tb) AS s ON d.id = s.id UNION ALL SELECT s.id FROM (SELECT id FROM tc) AS d RIGHT JOIN (SELECT id FROM tu) AS s ON d.id = s.id ORDER BY id',
    tl: ['select::null::ta', 'select::null::tb', 'select::null::tc', 'select::null::tu'],
    cl: ['select::d::id', 'select::null::id', 'select::s::id'],
  },
  {
    // Derived in the first branch only.
    sql: 'SELECT d.id FROM (SELECT id FROM ta) AS d UNION ALL SELECT b FROM t2',
    tl: ['select::null::ta', 'select::null::t2'],
    cl: ['select::d::id', 'select::null::id', 'select::null::b'],
  },
  {
    // Derived in the last branch only: the earlier plain table stays first (branch order beats
    // the per-select derived-first rule across branches).
    sql: 'SELECT a FROM t1 UNION ALL SELECT d.x FROM (SELECT x FROM t3) AS d',
    tl: ['select::null::t1', 'select::null::t3'],
    cl: ['select::null::a', 'select::d::x', 'select::null::x'],
  },
  {
    // Derived nested in a join group of the first branch: derived-first only inside its branch.
    sql: 'SELECT a FROM t1 JOIN (SELECT x FROM t3) AS d ON 1 UNION ALL SELECT e FROM t4',
    tl: ['select::null::t3', 'select::null::t1', 'select::null::t4'],
    cl: ['select::null::a', 'select::null::x', 'select::null::e'],
  },
  {
    // A repeated plain table across branches is deduplicated (first wins).
    sql: 'SELECT a FROM t1 UNION SELECT a FROM t1',
    tl: ['select::null::t1'],
    cl: ['select::null::a'],
  },
  {
    // Three branches mixing a derived head, a plain middle and a derived joined with a plain tail.
    sql: 'SELECT d.c FROM (SELECT id AS c FROM ta) AS d UNION SELECT b FROM t2 UNION ALL SELECT e.id FROM (SELECT id FROM t3) AS e JOIN t4 ON e.id = t4.id',
    tl: ['select::null::ta', 'select::null::t2', 'select::null::t3', 'select::null::t4'],
    cl: ['select::d::c', 'select::null::id', 'select::null::b', 'select::e::id', 'select::t4::id'],
  },
  {
    // WP-C3b B4 moved this from the decline list: a branch's IN-subquery tables merge in the
    // branch's own slot (subquery names after its derived names, before its plain names), while a
    // later branch's derived name keeps its own slot after the earlier branch's plain name.
    sql: 'SELECT a FROM t1 WHERE a IN (SELECT x FROM t2) UNION SELECT d.x FROM (SELECT 1 AS x FROM t3) AS d',
    tl: ['select::null::t2', 'select::null::t1', 'select::null::t3'],
    cl: ['select::null::a', 'select::null::x', 'select::d::x'],
  },
]

for (const pin of PINS) {
  test(`union chain with derived branches: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
    const a = parser.astify(pin.sql, opts) as { tableList?: string[] }
    assert.equal(a.tableList, undefined, pin.sql)
  })
}

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('B2 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: chain shapes whose lists still need work. The parenthesized tail route still
// declines a derived branch. The first branch's IN-subquery merge became native with WP-C3b B4.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: '(SELECT a FROM (SELECT 1 AS a FROM t) d) UNION (SELECT b FROM t2) ORDER BY 1', reason: 'derived-nested' },
  { sql: '(SELECT a FROM t1 WHERE a IN (SELECT x FROM t2)) UNION ALL (SELECT b FROM t3)', reason: 'union-subquery' },
]

test('B2 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B2 decline form keeps Peggy's result or error: ${d.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

// Malformed chains stay on Peggy's error route with its exact message and position.
for (const sql of [
  'SELECT d.id FROM (SELECT id FROM ta) AS d UNION ALL',
  'SELECT d.id FROM (SELECT id FROM ta) AS d UNION SELECT',
]) {
  test(`B2 malformed chain keeps Peggy's error: ${sql}`, () => {
    assertMatchesPeggy(sql)
  })
}

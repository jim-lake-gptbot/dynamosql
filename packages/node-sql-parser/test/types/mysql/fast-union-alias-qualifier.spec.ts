import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-B B8 (union-alias-qualifier, 2 corpus ids): a UNION chain whose branches use aliased
// plain tables AND qualified column references joins the fast path. The last branch's
// finishColumnList runs over the cumulative list with the whole chain's alias map, which is what
// Peggy's per-branch table_ref_list refresh produces whenever the branches agree on an alias; two
// branches mapping one alias to different tables decline there as an alias-conflict. Corpus
// repros: memory/memory_union.sql#41-42. MySQL 8.4 accepts every pinned positive.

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
    // memory_union.sql#41: both branches join the same two aliased tables, qualifiers swapped.
    sql: 'SELECT a.id, b.v FROM ua a JOIN ub b ON a.id = b.id UNION SELECT b.id, a.v FROM ub b JOIN ua a ON a.id = b.id ORDER BY 1, 2',
    tl: ['select::null::ua', 'select::null::ub'],
    cl: ['select::ua::id', 'select::ub::v', 'select::ub::id', 'select::ua::v'],
  },
  {
    // memory_union.sql#42: the LEFT JOIN / UNION ALL variant.
    sql: 'SELECT a.id, b.v FROM ua a LEFT JOIN ub b ON a.id = b.id UNION ALL SELECT b.id, a.v FROM ub b LEFT JOIN ua a ON a.id = b.id ORDER BY 1, 2',
    tl: ['select::null::ua', 'select::null::ub'],
    cl: ['select::ua::id', 'select::ub::v', 'select::ub::id', 'select::ua::v'],
  },
  {
    // Different aliases per branch: each entry follows its own branch's alias map.
    sql: 'SELECT a.x FROM ta a UNION SELECT b.y FROM tb b',
    tl: ['select::null::ta', 'select::null::tb'],
    cl: ['select::ta::x', 'select::tb::y'],
  },
  {
    // Alias in one branch, plain column in the other.
    sql: 'SELECT a.x FROM ta a UNION ALL SELECT x FROM tb',
    tl: ['select::null::ta', 'select::null::tb'],
    cl: ['select::ta::x', 'select::null::x'],
  },
  {
    // A branch that repeats an earlier mapping is deduplicated, not re-appended.
    sql: 'SELECT a.id, b.v FROM ta a JOIN tb b ON a.id = b.id UNION ALL SELECT a.id FROM ta a',
    tl: ['select::null::ta', 'select::null::tb'],
    cl: ['select::ta::id', 'select::tb::v', 'select::tb::id'],
  },
  {
    // Comma aliased list in the first branch.
    sql: 'SELECT a.x, b.y FROM ta a, tb b UNION SELECT b.x FROM tb b',
    tl: ['select::null::ta', 'select::null::tb'],
    cl: ['select::ta::x', 'select::tb::y', 'select::tb::x'],
  },
]

for (const pin of PINS) {
  test(`alias+qualifier union chain: ${pin.sql.slice(7, 55)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

// All positives must stay on the fast path (no Peggy fallback) for both APIs.
test('B8 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned decline: one alias mapping two tables across branches. Peggy accepts it with a
// branch-local rewrite; the cumulative alias map declines.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'SELECT a.x FROM ta a UNION SELECT a.y FROM tb a', reason: 'alias-conflict' },
]

test('B8 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B8 decline form keeps Peggy's result or error: ${d.sql}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

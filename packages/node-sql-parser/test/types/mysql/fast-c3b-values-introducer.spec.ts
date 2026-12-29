import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-C3b B10 (introducer): adjacent single-quoted literals after a charset introducer
// concatenate onto one node. literal_basic alt 1 reads `intro literal_string`, and literal_string
// itself takes the head+tail adjacent run, so `_utf8mb4'a' 'b'` is a single node with value 'ab'
// and prefix as typed. A COLLATE suffix follows the whole run (literal_basic's own ce), and a
// second COLLATE lands on a direct key, exactly like the bare-string reader. N'x' (natural_string
// has no run) and the double-quoted _binary form keep declining; a gap between the introducer and
// the string is not an introducer at all. MySQL 8.4 accepts every pinned positive (zz_parser_chk
// session 2026-12-28).

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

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
  { sql: "VALUES ROW(1 COLLATE utf8mb4_bin, _utf8mb4'a' 'b')", tl: [], cl: [] },
  { sql: "VALUES ROW(_utf8mb4'a' 'b' 'c' COLLATE utf8mb4_bin)", tl: [], cl: [] },
  { sql: "VALUES ROW(_binary'a' 'b', _latin1'c' 'd')", tl: [], cl: [] },
  { sql: "SELECT _utf8mb4'a' 'b' AS x", tl: [], cl: ['select::null::ab'] },
  { sql: "INSERT INTO uu (id) VALUES (1) ON DUPLICATE KEY UPDATE name = _utf8mb4'a' 'b'", tl: ['insert::null::uu'], cl: ['insert::uu::id'] },
]

for (const pin of PINS) {
  test(`introducer string run: ${pin.sql.slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
    const a = parser.astify(pin.sql, opts) as { tableList?: string[] }
    assert.equal(a.tableList, undefined, pin.sql)
  })
}

// The run is one node: concatenated value, prefix as typed, suffix after the whole run.
test('the run produces one node with prefix and suffix', () => {
  const ast = parser.astify("VALUES ROW(_utf8mb4'a' 'b' COLLATE utf8mb4_bin)", opts) as unknown as {
    values: Array<{ value: Array<{ type: string, value: string, prefix: string, suffix: { collate: { collate: { name: string } } } }> }>
  }
  const lit = ast.values[0].value[0]
  assert.equal(lit.type, 'single_quote_string')
  assert.equal(lit.value, 'ab')
  assert.equal(lit.prefix, '_utf8mb4')
  assert.equal(lit.suffix.collate.collate.name, 'utf8mb4_bin')
})

test('B10 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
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

// Pinned declines: N'x' has no concat run; a double-quoted neighbour has none either; a gap is not
// an introducer (the VALUES row reader declines the shape).
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: "VALUES ROW(N'a' 'b')", reason: 'introducer' },
  { sql: "VALUES ROW(_utf8mb4'a' \"b\")", reason: 'introducer' },
  { sql: "VALUES ROW(_utf8mb4 'a')", reason: 'row' },
]

test('B10 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B10 decline form keeps Peggy's result or error: ${d.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

test('B10 malformed forms throw Peggy errors', () => {
  assertMatchesPeggy("VALUES ROW(_utf8mb4'a' 'b")
  assertMatchesPeggy("VALUES ROW(_utf8mb4'a' COLLATE)")
})

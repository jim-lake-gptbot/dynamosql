import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// T4b-S1: the no-FROM tail short-circuit in parseSelectBlock (select.ts). When the AST-only route
// reaches the end of input right after the column clause (plus an optional leading INTO), it returns
// the `!collectMeta` tail directly instead of running the ten absent-clause probes. These shapes pin
// that boundary byte-for-byte against the Peggy oracle on both APIs, keep every form on the fast
// route under MYSQL_FAST_ONLY_TRAP=1, and pin the near-miss shapes (clause after the items) that
// must fall through to the general clause region unchanged.

const opts = { database: 'MySQL' }

// Shapes that reach the short-circuit (end of input after the column clause / INTO).
const FLAT = [
  'SELECT NOW() AS t',
  'SELECT *',
  'SELECT 1, 2+3 AS x, CAST(7 AS CHAR) AS c',
  'SELECT a INTO @x',
  "SELECT 'x' INTO OUTFILE '/tmp/out.txt'",
  'SELECT (SELECT a FROM u) AS x',
  'SELECT @v := 1 AS y',
  "SELECT _utf8mb4'a' AS z",
  'SELECT COUNT(*) AS c',
  'SELECT a /* trailing comment */',
  'SELECT DISTINCT 1',
  'SELECT a FROM t',
  'SELECT a FROM (SELECT b) x',
  'SELECT 1 UNION SELECT 2',
  'SELECT 1 LIMIT 1',
]

for (const sql of FLAT) {
  test(`the no-FROM tail and its near-misses match Peggy byte-for-byte: ${sql}`, () => {
    assert.equal(
      JSON.stringify(new Parser().astify(sql, opts)),
      JSON.stringify(new PeggyParser().astify(sql, opts)),
    )
    assert.equal(
      JSON.stringify(new Parser().parse(sql, opts)),
      JSON.stringify(new PeggyParser().parse(sql, opts)),
    )
  })
}

test('the flat and near-miss forms stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(FLAT)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

// A second token where a clause or item separator cannot sit must stay a Peggy rejection (the
// short-circuit only fires at true end of input, so these never reach it).
for (const sql of ['SELECT 1 2', "SELECT 'a' 'b' 'c' FROM", 'SELECT FROM']) {
  test(`tail-shape near-misses keep the Peggy error: ${sql}`, () => {
    let relMsg: string | null = null
    let pegMsg: string | null = null
    try { new Parser().astify(sql, opts) } catch (e) { relMsg = (e as Error).message }
    try { new PeggyParser().astify(sql, opts) } catch (e) { pegMsg = (e as Error).message }
    assert.notStrictEqual(relMsg, null, `${sql} must still be rejected`)
    assert.equal(relMsg, pegMsg)
  })
}

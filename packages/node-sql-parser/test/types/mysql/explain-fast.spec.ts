import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { Parser } from './parser-loader.mjs'

// Compares the parser under test (release build, or the Peggy build when
// NODE_SQL_PARSER_BUILD is set) with the Peggy-only bundle. In Peggy mode both sides are the same
// parser, so the comparison checks determinism only. Fast-path routing is checked separately with
// MYSQL_FAST_ONLY_TRAP=1 in a release process, not in this spec.

const require = createRequire(import.meta.url)
const PeggyParser = require('../../../bench-results/peggy-build/mysql.js').Parser

const explainSql = readFileSync(join(import.meta.dirname, 'explain.sql'), 'utf8')
  .split(';\n')
  .map((s) => s.trim())
  .filter((s) => s.length > 0)
  .map((s) => s.replace(/;$/, ''))

const opts = { database: 'MySQL' }

type Outcome = { ok: true; value: unknown } | { ok: false; message: string }

function run(make: () => { astify: (s: string, o: unknown) => unknown; parse: (s: string, o: unknown) => unknown }, api: 'astify' | 'parse', sql: string, o: unknown = opts): Outcome {
  try {
    return { ok: true, value: make()[api](sql, o) }
  } catch (e) {
    return { ok: false, message: (e as Error).message }
  }
}

function sameOutcome(api: 'astify' | 'parse', sql: string, o?: unknown): void {
  const fast = run(() => new Parser(), api, sql, o)
  const peggy = run(() => new PeggyParser(), api, sql, o)
  if (!fast.ok || !peggy.ok) {
    assert.equal(fast.ok, peggy.ok, `accept/reject differs for: ${sql}`)
    assert.equal((fast as { message: string }).message, (peggy as { message: string }).message, sql)
    return
  }
  assert.deepStrictEqual(fast.value, peggy.value, `${api} differs for: ${sql}`)
}

test('every explain.sql statement matches Peggy on astify and parse', () => {
  for (const sql of explainSql) {
    sameOutcome('astify', sql)
    sameOutcome('parse', sql)
  }
})

test('mixed case, comments and whitespace match Peggy', () => {
  const cases = [
    'explain select * from users',
    'Explain Select id from t where a = 1',
    '/* hint */ EXPLAIN SELECT id FROM t',
    'EXPLAIN /* c */ SELECT id FROM t',
    'EXPLAIN\n\tSELECT  id\nFROM t;',
    'EXPLAIN SELECT id FROM t;',
  ]
  for (const sql of cases) {
    sameOutcome('astify', sql)
    sameOutcome('parse', sql)
  }
})

test('FORMAT forms match Peggy, including quoted and mixed case values', () => {
  const cases = [
    'EXPLAIN FORMAT=JSON SELECT id FROM t',
    'EXPLAIN FORMAT=TREE SELECT id FROM t',
    'EXPLAIN FORMAT=TRADITIONAL SELECT id FROM t',
    'explain format = json select id from t',
    "EXPLAIN FORMAT='JSON' SELECT id FROM t",
    'EXPLAIN FORMAT="tree" SELECT id FROM t',
    'EXPLAIN FORMAT=JSON SELECT id FROM t;',
  ]
  for (const sql of cases) {
    sameOutcome('astify', sql)
    sameOutcome('parse', sql)
  }
})

test('FORMAT is absent from the AST for plain EXPLAIN and set uppercase when present', () => {
  const plain = new Parser().parse('EXPLAIN SELECT id FROM t', opts) as { ast: { type: string; format?: string } }
  assert.equal(plain.ast.type, 'explain')
  assert.equal('format' in plain.ast, false)
  const json = new Parser().parse('EXPLAIN FORMAT=json SELECT id FROM t', opts) as { ast: { format?: string } }
  assert.equal(json.ast.format, 'JSON')
})

test('invalid FORMAT and EXPLAIN shapes match Peggy (accept or reject identically)', () => {
  const cases = [
    'EXPLAIN FORMAT=XML SELECT id FROM t',
    'EXPLAIN FORMAT=JSON',
    'EXPLAIN FORMAT=JSON FORMAT=TREE SELECT id FROM t',
    'EXPLAIN FORMAT JSON SELECT id FROM t',
    "EXPLAIN FORMAT='JSON\" SELECT id FROM t",
    'EXPLAIN FORMAT=JSONX SELECT id FROM t',
    'EXPLAIN FORMAT=JSON SELECT id FROM t garbage',
    'EXPLAIN SELECT id FROM t garbage',
  ]
  for (const sql of cases) {
    sameOutcome('astify', sql)
    sameOutcome('parse', sql)
  }
})

test('description-form EXPLAIN and EXPLAIN of non-SELECT match Peggy', () => {
  const cases = [
    'EXPLAIN t',
    'EXPLAIN t col',
    "EXPLAIN t 'col%'",
    'EXPLAIN DELETE FROM t WHERE a = 1',
    'EXPLAIN UPDATE t SET a = 1',
    'EXPLAIN SELECT id FROM t UNION SELECT id FROM u',
  ]
  for (const sql of cases) {
    sameOutcome('astify', sql)
    sameOutcome('parse', sql)
  }
})

test('nested SELECT and multiple statements match Peggy', () => {
  const cases = [
    'EXPLAIN SELECT * FROM (SELECT id FROM t) AS d',
    'EXPLAIN SELECT id FROM t WHERE id IN (SELECT user_id FROM u)',
    'EXPLAIN SELECT id FROM t; SELECT 1',
    'SELECT 1; EXPLAIN SELECT id FROM t',
  ]
  for (const sql of cases) {
    sameOutcome('parse', sql)
  }
})

test('location option matches Peggy', () => {
  sameOutcome('parse', 'EXPLAIN SELECT id FROM t', { database: 'MySQL', parseOptions: { includeLocations: true } })
})

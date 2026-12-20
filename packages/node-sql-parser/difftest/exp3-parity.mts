// Targeted parity for the fused operand read (BENCH_TODO experiment 3). Compares the candidate
// build with the current Peggy reference (bench/reference/mysql.mjs) for astify and parse, raw and
// without projection, with key order, undefined and error text.
// Usage (package dir): tsx difftest/exp3-parity.mts. Exit 1 on any difference.
import assert from 'node:assert/strict'
import { CANDIDATE_BUILD } from './build-candidate.mts'
import { loadReference } from '../bench/select.mjs'

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}

const CandidateCtor = (await import(CANDIDATE_BUILD)).Parser as new () => ParserLike
const ReferenceCtor = (await loadReference()) as new () => ParserLike
const candidate = new CandidateCtor()
const control = new ReferenceCtor()

// Encodes a value with key order and undefined preserved.
function encode(value: unknown): string {
  if (value === undefined) return '<undef>'
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? String(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  return `{${Object.keys(value).map((k) => `${JSON.stringify(k)}:${encode((value as Record<string, unknown>)[k])}`).join(',')}}`
}

function outcome(fn: () => unknown): string {
  try {
    return `ok ${encode(fn())}`
  } catch (e) {
    return `err ${(e as Error).message}`
  }
}

const SQL: string[] = [
  'SELECT a.b FROM t',
  'SELECT a(1) FROM t',
  'SELECT 1e3 FROM t',
  'SELECT 1+2*3 FROM t',
  'SELECT - 1 FROM t',
  'SELECT -1 FROM t',
  'SELECT a FROM t WHERE a = 1 OR b = 2',
  'SELECT a FROM t WHERE a = 1',
  'SELECT a = 1 OR b = 2 FROM t',
  'SELECT a, b, 3 FROM t',
  'SELECT a +',
  'SELECT a FROM',
  'SELECT a = ',
  'SELECT 1 FROM',
  'SELECT .5 FROM t',
  'SELECT 1.5e2 FROM t',
  'SELECT 1. FROM t',
  'SELECT 0x41 FROM t',
  "SELECT X'41' FROM t",
  'SELECT 0b1010 FROM t',
  'SELECT select FROM t',
  'SELECT `select` FROM t',
  'SELECT key FROM t',
  'SELECT a COLLATE utf8mb4_bin FROM t',
  'SELECT a->"$.x" FROM t',
  'SELECT DATE FROM t',
  'SELECT NULL, TRUE, a FROM t',
  'SELECT CURRENT_TIMESTAMP, a FROM t',
  'SELECT a.b.c FROM t',
  'SELECT a FROM t WHERE b IN (SELECT c FROM u)',
  'SELECT 99999999999999999999 FROM t',
  'SELECT a AS x, 5 AS y FROM t WHERE x = 5',
  'SELECT a FROM t LIMIT 1',
  'SELECT a FROM t ORDER BY 1',
  'SELECT a FROM t WHERE a = 1 LIMIT 2;',
]

const OPTIONS: unknown[] = [undefined, { database: 'MySQL' }, { database: 'MySQL', trimQuery: false }]

let checks = 0
const diffs: string[] = []
for (const sql of SQL) {
  for (const opt of OPTIONS) {
    for (const method of ['astify', 'parse'] as const) {
      checks++
      const want = outcome(() => control[method](sql, opt))
      const got = outcome(() => candidate[method](sql, opt))
      if (want !== got) diffs.push(`${method} ${JSON.stringify(opt)} ${sql}\n  control:   ${want}\n  candidate: ${got}`)
    }
  }
}

// Fresh result objects: two calls must not share the returned node.
const first = candidate.astify('SELECT a FROM t', { database: 'MySQL' }) as { columns: unknown[] }
const second = candidate.astify('SELECT a FROM t', { database: 'MySQL' }) as { columns: unknown[] }
assert.notStrictEqual(first, second)
assert.notStrictEqual(first.columns[0], second.columns[0])
checks++

console.log(`exp3-parity checks=${checks} diffs=${diffs.length}`)
for (const d of diffs.slice(0, 20)) console.log(d)
if (diffs.length > 0) process.exit(1)
console.log('exp3 parity ok')

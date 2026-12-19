// Explicit regression cases for SQL that was saved in difftest/regressions/ at commit 49f29d1
// and later overwritten by other minimized mismatches (b12-001, b2-001, b2-002, b5-001, b7-001).
// The old files are not restored. Their statements are listed inline here.
//
// For each case:
//   - If the frozen Peggy reference (bench/baseline/mysql.mjs) throws, the fast path must return
//     UNSUPPORTED.
//   - If Peggy parses, a handled fast result must deep-equal Peggy's parse() and astify() output,
//     with key order and undefined-vs-missing preserved.
//   - A declined (UNSUPPORTED) result is reported, not failed.
//
// Usage (from the package dir):
//   node --import tsx difftest/regression-cases.mts

import { projectReference } from './nested-projection.mts'
import { BASELINE_BUILD, buildFastBundle } from './build-candidate.mts'

interface Case {
  // Name of the tracked file this SQL came from at 49f29d1.
  origin: string
  sql: string
}

const CASES: Case[] = [
  { origin: 'b12-001 (49f29d1)', sql: 'CREATE TABLE t_x (SELECT a.id, x.b FROM a JOIN (SELECT id, b FROM u) x ON x.id = a.id)' },
  { origin: 'b2-001 (49f29d1)', sql: 'SELECT CAST(a AS DECIMAL) FROM t' },
  { origin: 'b2-002 (49f29d1)', sql: 'SELECT id, CAST(other AS DECIMAL) FROM _dynamodb.foo WHERE CAST(id AS SIGNED) > 100 ORDER BY id' },
  // Peggy rejects this input (the @v variable). Fast must not handle it.
  { origin: 'b5-001 (49f29d1)', sql: 'SELECT\tx.k, x.k\tFrom\t`my db`.x1AS y  inner  join dualas  b ON @v' },
  { origin: 'b7-001 (49f29d1)', sql: 'CREATE TABLE t2 AS (SELECT a FROM t1 WHERE a IN (SELECT 1 FROM t3))' },
]

const { tryFast, UNSUPPORTED } = (await import(await buildFastBundle())) as {
  tryFast: (sql: string, opts?: unknown) => unknown
  UNSUPPORTED: symbol
}
const { Parser } = (await import(BASELINE_BUILD)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): unknown, astify(sql: string, opts?: unknown): unknown }
}
const baseline = new Parser()
const PARSE_OPTS = { database: 'mysql', trimQuery: false }
const CAND_OPTS = { includeLocations: false }

function encode(value: any): string {
  if (value === undefined) return '"<undefined>"'
  if (value === null) return 'null'
  if (typeof value === 'number') return Object.is(value, -0) ? '{"$num":"-0"}' : `{"$num":${JSON.stringify(String(value))}}`
  if (typeof value === 'bigint') return `{"$bigint":"${value.toString()}"}`
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  if (typeof value === 'object') {
    return `{${Object.keys(value).map((key) => `${JSON.stringify(key)}:${encode(value[key])}`).join(',')}}`
  }
  return `"<${typeof value}>"`
}

let failures = 0
let declined = 0
for (const { origin, sql } of CASES) {
  let peggyParse: unknown
  let peggyAstify: unknown
  let peggyOk = true
  try {
    peggyParse = projectReference('parse', baseline.parse(sql, PARSE_OPTS))
    peggyAstify = projectReference('astify', baseline.astify(sql, PARSE_OPTS))
  } catch {
    peggyOk = false
  }
  const fastParse = tryFast(sql, CAND_OPTS)
  const fastAstify = tryFast(sql, CAND_OPTS)
  if (!peggyOk) {
    if (fastParse === UNSUPPORTED) {
      console.log(`ok       ${origin}: Peggy rejects, fast declines`)
    } else {
      failures += 1
      console.log(`FAIL     ${origin}: Peggy rejects but fast handled it`)
    }
    continue
  }
  if (fastParse === UNSUPPORTED) {
    declined += 1
    console.log(`declined ${origin}: fast path declines (fallback to Peggy)`)
    continue
  }
  const parseSame = encode(fastParse) === encode(peggyParse)
  const astifySame = encode((fastAstify as { ast?: unknown }).ast) === encode(peggyAstify)
  if (parseSame && astifySame) {
    console.log(`ok       ${origin}: fast matches Peggy parse and astify`)
  } else {
    failures += 1
    console.log(`FAIL     ${origin}: parse ${parseSame ? 'same' : 'differs'}, astify ${astifySame ? 'same' : 'differs'}`)
  }
}

console.log(`cases: ${CASES.length}, declined: ${declined}, failures: ${failures}`)
process.exit(failures > 0 ? 1 : 0)

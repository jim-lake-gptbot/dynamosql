// Step-4 evidence: shallow-UNION public-API parity + astOnly + routing (native must not trap).
// Candidate = fresh esbuild bundle of CURRENT src (mysql-fast.ts), full parse + astOnly.
// Reference  = standalone Peggy bundle (bench/reference/mysql.mjs via BASELINE_BUILD).
// Control    = saved 679c056 bundle ($CONTROL_DIR/mysql.mjs) when CONTROL_DIR is set.
import path from 'node:path'
import { BASELINE_BUILD, buildFastBundle } from './build-candidate.mts'

const CAND_OPTS = { includeLocations: false }
const PARSE_OPTS = { database: 'mysql', trimQuery: false }

const SQLS: string[] = [
  'SELECT (SELECT MAX(id) FROM e)\nFROM a JOIN (SELECT id FROM c) y USING(id)\nUNION ALL SELECT 1',
  'SELECT id FROM a UNION ALL SELECT id FROM c',
  'SELECT (SELECT MAX(id) FROM e) FROM a UNION ALL SELECT (SELECT MAX(id) FROM c) FROM b',
  'SELECT id FROM a JOIN (SELECT id FROM c) y USING(id) UNION SELECT id FROM a',
  'SELECT a.id FROM a JOIN b ON a.id = b.id UNION SELECT a.id FROM a JOIN c USING(id)',
  'SELECT a.id FROM a JOIN b USING(id) UNION SELECT a.id FROM a JOIN c USING(id)',
  'SELECT (SELECT MAX(id) FROM e) FROM a JOIN (SELECT id FROM c) y USING(id) UNION ALL SELECT b.id FROM b',
  'SELECT (SELECT MAX(id) FROM e) FROM a UNION ALL SELECT c.id FROM c',
  'SELECT a.id FROM a JOIN (SELECT id FROM c) y USING(id) UNION ALL SELECT (SELECT MAX(id) FROM e) FROM b',
  'SELECT a.id FROM a UNION SELECT a.id FROM a JOIN c USING(id)',
]

// --- encode + firstDivergence, ported from combinations.mts (key order, undefined-vs-absent). ---
function encode(value: any): string {
  if (value === undefined) return '"<undefined>"'
  if (value === null) return 'null'
  if (typeof value === 'number') return Object.is(value, -0) ? '{"$num":"-0"}' : `{"$num":${JSON.stringify(String(value))}}`
  if (typeof value === 'bigint') return `{"$bigint":"${value.toString()}"}`
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  if (typeof value === 'object') return `{${Object.keys(value).map((k) => `${JSON.stringify(k)}:${encode(value[k])}`).join(',')}}`
  return `"<${typeof value}>"`
}
function shapeOf(value: any): string {
  if (value === undefined) return 'missing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}
function firstDivergence(a: any, b: any, p = ''): string | null {
  if (encode(a) === encode(b)) return null
  const sa = shapeOf(a); const sb = shapeOf(b)
  if (sa !== sb) return `${p || '<root>'}: ${sa} vs ${sb}`
  if (sa === 'array') {
    if (a.length !== b.length) return `${p}.length ${a.length} vs ${b.length}`
    for (let i = 0; i < a.length; i += 1) { const d = firstDivergence(a[i], b[i], `${p}[${i}]`); if (d !== null) return d }
    return null
  }
  if (sa === 'object') {
    const ka = Object.keys(a); const kb = Object.keys(b)
    for (let i = 0; i < Math.max(ka.length, kb.length); i += 1) {
      if (ka[i] !== kb[i]) return `${p}{${i}}: key ${ka[i] ?? '<missing>'} vs ${kb[i] ?? '<missing>'}`
      const d = firstDivergence(a[ka[i]], b[ka[i]], `${p}.${ka[i]}`); if (d !== null) return d
    }
    return null
  }
  return `${p || '<root>'}: ${encode(a)} vs ${encode(b)}`
}

process.env.MYSQL_FAST_ONLY_TRAP = '1' // accepted native cases must NOT trap (fall to Peggy)
const fastBundle = await buildFastBundle()
const fastMod = (await import(fastBundle)) as {
  default: (peggyParse: (input: string, opts?: unknown) => unknown) => {
    (sql: string, opts?: unknown): { tableList?: string[], columnList?: string[], ast?: unknown }
    astOnly(sql: string, opts?: unknown): unknown
  }
}
const fast = fastMod.default((input: string) => { throw new Error(`peggy-reached:${String(input).slice(0, 40)}`) })
const { Parser: RefParser } = (await import(BASELINE_BUILD)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): { tableList?: string[], columnList?: string[], ast?: unknown }, astify(sql: string, opts?: unknown): unknown }
}
const ref = new RefParser()

let control: { parse(sql: string, opts?: unknown): { tableList?: string[] } } | null = null
if (process.env.CONTROL_DIR) {
  const { Parser: Cp } = (await import(path.join(process.env.CONTROL_DIR, 'mysql.mjs'))) as { Parser: new () => { parse(sql: string, opts?: unknown): { tableList?: string[] } } }
  control = new Cp()
}

let allOk = true
for (let i = 0; i < SQLS.length; i += 1) {
  const sql = SQLS[i]
  const pgEnv = ref.parse(sql, PARSE_OPTS)
  const pgAst = ref.astify(sql, PARSE_OPTS)
  let cand: ReturnType<typeof fast>
  let candAst: unknown
  try {
    cand = fast(sql, CAND_OPTS)
    candAst = fast.astOnly(sql, CAND_OPTS)
  } catch (err) {
    allOk = false
    const name = (err as Error).name
    console.log(`\n[${i + 1}] ${sql.replace(/\n/g, ' ')}\n  NOT NATIVE: fast route threw ${name} (${String((err as Error).message).slice(0, 80)})`)
    continue
  }
  const tl = (cand.tableList ?? []).map((s) => s.split('::').pop()).join(',')
  const ptl = (pgEnv.tableList ?? []).map((s) => s.split('::').pop()).join(',')
  const ctl = control ? (control.parse(sql, PARSE_OPTS).tableList ?? []).map((s) => s.split('::').pop()).join(',') : 'n/a'
  const dTl = firstDivergence(cand.tableList, pgEnv.tableList, 'tableList')
  const dCl = firstDivergence(cand.columnList, pgEnv.columnList, 'columnList')
  const dAst = firstDivergence(cand.ast, pgAst, 'full.ast vs peggy.astify')
  const dOnly = firstDivergence(candAst, pgAst, 'astOnly vs peggy.astify')
  const dSelf = firstDivergence(cand.ast, candAst, 'full.ast vs astOnly')
  const ok = dTl === null && dCl === null && dAst === null && dOnly === null && dSelf === null
  if (!ok) allOk = false
  console.log(`\n[${i + 1}] ${sql.replace(/\n/g, ' ')}`)
  console.log(`  tableList  cand=${tl}  peggy=${ptl}  control=${ctl}  ${dTl === null ? 'MATCH' : `DIVERGE ${dTl}`}`)
  console.log(`  columnList ${dCl === null ? 'MATCH' : `DIVERGE ${dCl}`}  full.ast ${dAst === null ? 'MATCH' : `DIVERGE ${dAst}`}`)
  console.log(`  astOnly ${dOnly === null ? 'MATCH' : `DIVERGE ${dOnly}`}  internal(full.ast=astOnly) ${dSelf === null ? 'MATCH' : `DIVERGE ${dSelf}`}`)
}
console.log(`\nRESULT: ${allOk ? 'ALL PARITY OK' : 'PARITY FAILURES PRESENT'}`)
process.exit(allOk ? 0 : 1)

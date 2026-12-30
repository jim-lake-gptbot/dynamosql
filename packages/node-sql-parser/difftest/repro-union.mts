// Reproduction: metadata tableList ordering bug in UNION chains.
// Runs the bug statement through (a) the current src fast bundle, (b) the saved control bundle,
// (c) the standalone Peggy reference bundle, and prints parse().tableList for each.
import path from 'node:path'
import { BASELINE_BUILD, buildFastBundle } from './build-candidate.mts'

const SQL = process.argv[2]
  ?? 'SELECT (SELECT MAX(id) FROM e)\nFROM a JOIN (SELECT id FROM c) y USING(id)\nUNION ALL SELECT 1'
const CAND_OPTS = { includeLocations: false }
const PARSE_OPTS = { database: 'mysql', trimQuery: false }

const fastBundle = await buildFastBundle()
const fastMod = (await import(fastBundle)) as {
  default: (peggyParse: (input: string, opts?: unknown) => unknown) => {
    (sql: string, opts?: unknown): { tableList?: string[] }
  }
}
const fast = fastMod.default((input: string) => {
  throw new Error(`harness-peggy-reached: ${String(input).slice(0, 60)}`)
})

const { Parser: ControlParser } = (await import(process.env.CONTROL_DIR
  ? path.join(process.env.CONTROL_DIR, 'mysql.mjs')
  : BASELINE_BUILD)) as { Parser: new () => { parse(sql: string, opts?: unknown): { tableList?: string[] } } }
const { Parser: RefParser } = (await import(BASELINE_BUILD)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): { tableList?: string[] }, astify(sql: string, opts?: unknown): unknown }
}
const control = new ControlParser()
const ref = new RefParser()

const one = (sql: string): string => {
  const env = control.parse(sql, PARSE_OPTS)
  return (env.tableList ?? []).join(',')
}

console.log('SQL:', JSON.stringify(SQL))
if (process.env.CONTROL_DIR) {
  console.log('CONTROL (saved bundle) tableList:', one(SQL))
}
// Reference bundle: the control run above may already BE the reference when CONTROL_DIR unset.
console.log('PEGGY reference tableList:', (ref.parse(SQL, PARSE_OPTS).tableList ?? []).join(','))
try {
  console.log('CANDIDATE (current src) tableList:', (fast(SQL, CAND_OPTS).tableList ?? []).join(','))
} catch (err) {
  console.log('CANDIDATE (current src) threw:', (err as Error).name, (err as Error).message.slice(0, 120))
}

// Compares two built MySQL bundles on hand-written lexer edge cases.
// Usage: node --import tsx difftest/lex-tokens.mts --control <ctl.mjs> --candidate <cand.mjs>
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'

type ParserCtor = new () => { astify: (sql: string, opts: { database: string }) => unknown; parse?: unknown }

function argOf(flag: string): string {
  const i = process.argv.indexOf(flag)
  if (i < 0 || !process.argv[i + 1]) throw new Error(`missing ${flag}`)
  return path.resolve(process.argv[i + 1])
}

const load = async (file: string): Promise<ParserCtor> => {
  const mod = (await import(pathToFileURL(file).href)) as { Parser: ParserCtor }
  return mod.Parser
}

const ControlParser = await load(argOf('--control'))
const CandidateParser = await load(argOf('--candidate'))

const CASES: string[] = [
  'SELECT a$1, x2y FROM t',
  'SELECT Abc, aBC, ABC FROM T',
  'SELECT a FROM t WHERE MODIFY = 1',
  'SELECT 1 DIVx',
  'SELECT 1 DIV 2',
  'SELECT 7 MOD 3',
  "SELECT u&'x'",
  "SELECT U&'x'",
  "SELECT u & 'x'",
  'SELECT u&"x"',
  "SELECT 'é', '😀' AS 名",
  'SELECT `名`, `a``b` FROM t',
  'SELECT a FROM t -- trailing comment',
  'SELECT a /* inline */ FROM t',
  'SELECT a FROM',
  'SELECT a FROM t WHERE',
  "SELECT 'unterminated",
  'SELECT @x, @@global.sql_mode',
  'SELECT TRUE1',
  'SELECT DISTINCT1',
  'SELECT div_x FROM div_t',
  'SET mod_a = 1',
  'ALTER TABLE t MODIFY c INT',
  'SELECT x\'41\', 0x41, b\'1010\'',
  'SELECT ab, cd FROM t1 JOIN t2 ON t1.x = t2.x',
]

// Mutating a returned AST must not change a later parse of the same input.
const mutationTarget = new CandidateParser()
const first = mutationTarget.astify('SELECT a, b FROM t', { database: 'mysql' }) as { columns?: unknown[] }
if (Array.isArray(first.columns)) first.columns.length = 0
const afterMutation = JSON.stringify(mutationTarget.astify('SELECT a, b FROM t', { database: 'mysql' }))
const freshControl = JSON.stringify(new ControlParser().astify('SELECT a, b FROM t', { database: 'mysql' }))

// One parser instance for control and candidate, long input then short input, to catch carried state.
const longSql = `SELECT ${Array.from({ length: 200 }, (_, i) => `c${i}`).join(', ')} FROM t`
const longSeqCtl = new ControlParser()
const longSeqCand = new CandidateParser()
const seqInputs = [longSql, 'SELECT 1', longSql, 'SELECT a$1']

function run(parser: { astify: (s: string, o: { database: string }) => unknown }, sql: string): string {
  try {
    return JSON.stringify(parser.astify(sql, { database: 'mysql' }))
  } catch (e) {
    return `ERR:${(e as Error).message}`
  }
}

let failures = 0
let total = 0
for (const sql of CASES) {
  total++
  const ctl = run(new ControlParser(), sql)
  const cand = run(new CandidateParser(), sql)
  if (ctl !== cand) {
    failures++
    console.log(`MISMATCH astify: ${sql}\n  control:   ${ctl.slice(0, 300)}\n  candidate: ${cand.slice(0, 300)}`)
  }
}
for (const sql of seqInputs) {
  total++
  const ctl = run(longSeqCtl, sql)
  const cand = run(longSeqCand, sql)
  if (ctl !== cand) {
    failures++
    console.log(`MISMATCH sequence: ${sql.slice(0, 60)}`)
  }
}
total++
if (afterMutation !== freshControl) {
  failures++
  console.log('MISMATCH mutation: candidate AST changed by an earlier caller mutation')
}

console.log(`lex-tokens: ${total - failures} of ${total} checks match (${failures} mismatches)`)
console.log(`bundles: control=${readFileSync(argOf('--control')).length} bytes, candidate=${readFileSync(argOf('--candidate')).length} bytes`)
process.exit(failures === 0 ? 0 : 1)

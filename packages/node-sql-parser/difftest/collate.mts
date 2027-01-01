// Parity for COLLATE suffixes in the fast expression parser (src/mysql-fast/collate.ts and the
// primaries that call it). The candidate build is compared with the reference bench/reference/mysql.mjs for
// parse and astify, with and without includeLocations. Thrown errors are compared by message.
// The targets are the COLLATE occurrences in the fallback classes whose route is peggy in
// batch5-routes. A counted copy of the candidate bundle must show a fast astify hit, and no Peggy
// call, for a plain SELECT with a COLLATE suffix on a column.
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { candidatePath } from '../bench/select.mjs'
import { loadReference, loadRelease } from '../bench/select.mjs'

const Peggy = await loadReference()
const Candidate = await loadRelease()

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}

// Tracked inputs: bench/regressions/collate.json (statements frozen from the ignored reports).
const REGRESSIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bench', 'regressions')
const targetSql = (JSON.parse(readFileSync(path.join(REGRESSIONS, 'collate.json'), 'utf8')) as { statements: string[] }).statements
assert.equal(targetSql.length, 14, 'expected 14 peggy-route COLLATE target statements')

const VARIANTS = [
  'SELECT a COLLATE utf8mb4_bin FROM t',
  'SELECT t.a COLLATE utf8mb4_bin FROM t',
  'SELECT db1.t.a COLLATE utf8mb4_bin FROM db1.t',
  'SELECT CAST(a AS CHAR) COLLATE utf8mb4_bin FROM t',
  'SELECT CAST(a AS CHAR(10)) COLLATE utf8mb4_bin FROM t',
  'SELECT CAST(a AS JSON) COLLATE utf8mb4_bin FROM t',
  'SELECT f(a) COLLATE utf8mb4_bin FROM t',
  'SELECT f(a) COLLATE utf8mb4_bin AS x FROM t',
  'SELECT COUNT(a) COLLATE utf8mb4_bin FROM t',
  'SELECT @v COLLATE utf8mb4_bin FROM t',
  "SELECT _utf8mb4'str' COLLATE utf8mb4_bin FROM t",
  "SELECT 'str' COLLATE utf8mb4_bin FROM t",
  "SELECT 'a' 'b' COLLATE utf8mb4_bin FROM t",
  'SELECT 1 COLLATE utf8mb4_bin FROM t',
  'SELECT 1.5 COLLATE utf8mb4_bin FROM t',
  'SELECT TRUE COLLATE utf8mb4_bin FROM t',
  'SELECT FALSE COLLATE utf8mb4_bin FROM t',
  'SELECT X\'61\' COLLATE utf8mb4_bin AS r',
  'SELECT 0x61 COLLATE utf8mb4_bin AS r',
  "SELECT b'1' COLLATE utf8mb4_bin AS r",
  'SELECT a COLLATE utf8mb4_bin AS x FROM t',
  'SELECT a FROM t GROUP BY a COLLATE utf8mb4_bin',
  'SELECT a FROM t ORDER BY a COLLATE utf8mb4_bin',
  "SELECT a FROM t WHERE a COLLATE utf8mb4_bin = 'x'",
  "SELECT a FROM t WHERE a = 'x' COLLATE utf8mb4_bin",
  "SELECT j ->> '$.a' COLLATE utf8mb4_bin FROM t",
  "SELECT (j ->> '$.a') COLLATE utf8mb4_bin FROM t",
  "SELECT j -> '$.a' COLLATE utf8mb4_bin FROM t",
  'SELECT COLLATION(@c COLLATE utf8mb4_0900_ai_ci) AS result',
  "SELECT @c COLLATE utf8mb4_0900_ai_ci = 'A' AS result",
  'SELECT a COLLATE utf8mb4_bin = \'A\' FROM t',
  'SELECT CAST(\'[1]\' AS JSON) COLLATE UTF8MB4_BIN AS result',
]

// Malformed neighbours: each must decline to Peggy and throw the same message as Peggy.
const MALFORMED = [
  'SELECT a COLLATE',
  'SELECT a COLLATE =',
  'SELECT a COLLATE 1',
  'SELECT a COLLATE COLLATE utf8mb4_bin',
  'SELECT a COLLATE utf8mb4_bin COLLATE utf8mb4_bin FROM t',
  'SELECT a COLLATE \'utf8mb4_bin\' FROM t',
  'SELECT a COLLATE `utf8mb4_bin` FROM t',
  'SELECT a COLLATE binary FROM t',
  'SELECT a COLLATE select FROM t',
  'SELECT a COLLATE utf8mb4.bin FROM t',
  'SELECT @v COLLATE',
  'SELECT @v COLLATE =',
  'SELECT 1 COLLATE',
  'SELECT 1 COLLATE =',
  'SELECT TRUE COLLATE',
  'SELECT X\'61\' COLLATE',
  'SELECT CAST(a AS CHAR) COLLATE',
  'SELECT CAST(a AS CHAR) COLLATE =',
  'SELECT f(a) COLLATE',
  "SELECT 'a' COLLATE",
  "SELECT 'a' COLLATE =",
]

// Generated combinations: expression x COLLATE name x clause, first 100 in a fixed order.
const EXPRS = ['a', 't.a', 'CAST(a AS CHAR)', 'f(a)', '@v', "'str'", '1', 'TRUE']
const NAMES = ['utf8mb4_bin', 'utf8mb4_0900_ai_ci', 'utf8mb4_general_ci']
const CLAUSES = ['SELECT {e} COLLATE {n} FROM t', 'SELECT {e} COLLATE {n} AS x FROM t', 'SELECT a FROM t WHERE {e} COLLATE {n} = 1', 'SELECT a FROM t ORDER BY {e} COLLATE {n}', 'SELECT {e} COLLATE {n} = 1 FROM t']
const GENERATED: string[] = []
for (const clause of CLAUSES) for (const e of EXPRS) for (const n of NAMES) {
  GENERATED.push(clause.replace('{e}', e).replace('{n}', n))
}
const generated = GENERATED.slice(0, 100)
assert.equal(generated.length, 100, 'expected 100 generated statements')

const ALL = [...new Set([...targetSql, ...VARIANTS, ...MALFORMED, ...generated])]
const OPTIONS: Array<{ database: string, includeLocations?: boolean }> = [
  { database: 'MySQL' },
  { database: 'MySQL', includeLocations: true },
]

function outcome(fn: () => unknown): { ok: true, value: unknown } | { ok: false, message: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, name: (e as Error).name, message: String((e as Error).message) }
  }
}

const peggy = new (Peggy as unknown as new () => ParserLike)()
const candidate = new (Candidate as unknown as new () => ParserLike)()
let checks = 0
for (const sql of ALL) {
  for (const opt of OPTIONS) {
    for (const api of ['parse', 'astify'] as const) {
      const cand = outcome(() => candidate[api](sql, opt))
      const ref = outcome(() => peggy[api](sql, opt))
      const label = `${api} ${JSON.stringify(opt)} ${sql}`
      if (cand.ok && ref.ok) {
        assert.equal(
          JSON.stringify(cand.value),
          JSON.stringify(ref.value),
          `output differs from Peggy: ${label}`,
        )
      } else {
        assert.equal(cand.ok, ref.ok, `accept/reject differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.message, ref.ok ? '' : ref.message, `error differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.name, ref.ok ? '' : ref.name, `error class differs: ${label}`)
      }
      checks += 1
    }
  }
}

// Route check: a counted copy of the candidate bundle records the route for a plain SELECT with a
// COLLATE suffix on a column. A plain SELECT takes the parseSelectAstOnly branch in astOnly, which
// returns before the prepared route, so the counter goes there. It must report select-fast, and Peggy
// must not run.
const bundle = readFileSync(candidatePath(), 'utf8')
// Bundle shape: control binds an intermediate `body` and converts it; the direct-AST build (experiment A)
// binds the final SelectAst as `ast`. Exactly one shape may match (count pinned below).
const SELECT_FAST_CTRL = '        const body = parseSelectAstOnly(stripped.text);\n        if (body !== RESTART) {'
const SELECT_FAST_DIRECT = '        const ast = parseSelectAstOnly(stripped.text);\n        if (ast !== RESTART) {'
const PEGGY_ASTONLY = '  const result = peggyParse(input, parseOptions);\n  return result && result.ast;'
const selectDirect = bundle.split(SELECT_FAST_DIRECT).length - 1
assert.equal(selectDirect + (bundle.split(SELECT_FAST_CTRL).length - 1), 1, 'one SELECT astOnly branch expected')
const SELECT_FAST = selectDirect === 1 ? SELECT_FAST_DIRECT : SELECT_FAST_CTRL
const SELECT_VAR = selectDirect === 1 ? 'ast' : 'body'
assert.equal(bundle.split(PEGGY_ASTONLY).length - 1, 1, 'one astOnly Peggy fallback expected')
const dir = mkdtempSync(path.join(os.tmpdir(), 'collate-'))
const file = path.join(dir, 'collate-counted.mjs')
writeFileSync(file, bundle
  .replace(SELECT_FAST, `        const ${SELECT_VAR} = parseSelectAstOnly(stripped.text);\n        globalThis.__coll?.(${SELECT_VAR} === RESTART ? 'select-restart' : 'select-fast');\n        if (${SELECT_VAR} !== RESTART) {`)
  .replace(PEGGY_ASTONLY, `  globalThis.__coll?.('peggy-astify');\n${PEGGY_ASTONLY}`))
const mod = (await import(pathToFileURL(file).href)) as { Parser: new () => ParserLike }
rmSync(dir, { recursive: true, force: true })
let events: string[] = []
;(globalThis as unknown as { __coll?: (kind: string) => void }).__coll = (kind) => { events.push(kind) }
const PLAIN = 'SELECT a COLLATE utf8mb4_bin FROM t'
events = []
new mod.Parser().astify(PLAIN, { database: 'MySQL' })
assert.ok(events.includes('select-fast'), `plain COLLATE SELECT must take the fast SELECT path, saw ${events.join(',') || '(none)'}`)
assert.ok(!events.includes('peggy-astify'), `plain COLLATE SELECT must not call Peggy, saw ${events.join(',')}`)
checks += 2

console.log(`collate checks passed: ${checks} (${ALL.length} statements, ${targetSql.length} targets)`)

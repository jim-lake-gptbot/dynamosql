// Parity for the SUBSTRING FROM/FOR/comma forms with a trailing COLLATE suffix in the MySQL fast
// parser (src/mysql-fast/functions.ts tryParseSubstringCall). Before the fix the FROM form skipped
// the shared jsonb_expr suffix handling, so the COLLATE landed on the statement instead of the
// function node. The suite statements come from bench/regressions/substring-collate.json; the
// candidate build must equal the frozen Peggy reference for parse and astify, and the suite
// statements must be served by the fast SELECT route (no Peggy call) under astify.
//
// Usage (from the package dir):
//   node --import tsx difftest/substring-collate.mts   (exits nonzero on failure)

import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { candidatePath, loadReference, loadRelease } from '../bench/select.mjs'

const Peggy = await loadReference()
const Candidate = await loadRelease()

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}

// Tracked inputs: bench/regressions/substring-collate.json (statements frozen 2026-12-29).
const REGRESSIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bench', 'regressions')
const suite = JSON.parse(readFileSync(path.join(REGRESSIONS, 'substring-collate.json'), 'utf8')) as { suite: string, statements: string[] }
assert.equal(suite.suite, 'substring-collate', 'suite name must match the file name')
assert.equal(suite.statements.length, 7, 'expected 7 substring-collate targets')

const VARIANTS = [
  "SELECT SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin FROM t WHERE i = 1",
  "SELECT SUBSTRING(SUBSTRING('abc', 1), 1) COLLATE utf8mb4_bin",
  "SELECT SUBSTRING(SUBSTRING(SUBSTRING('abc', 1), 1), 1)",
  "SELECT SUBSTRING(SUBSTRING('abc' FROM 1 FOR 2) FROM 1) COLLATE utf8mb4_bin",
  "SELECT SUBSTRING('abc' FROM 1) collate utf8mb4_bin",
  "SELECT SUBSTRING('abc' FROM 1 FOR 2) COLLATE utf8mb4_bin + 'x'",
  'SELECT COUNT(SUBSTRING(s FROM 1) COLLATE utf8mb4_bin) FROM t',
  "SELECT SUBSTRING('abc' FROM 1) IN (SUBSTRING('d' FROM 2) COLLATE utf8mb4_bin)",
  'UPDATE t SET c = SUBSTRING(\'abc\' FROM 1) COLLATE utf8mb4_bin',
  "INSERT INTO t (c) VALUES (SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin)",
  "DELETE FROM t WHERE c = SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin",
  'SELECT SUBSTRING(a + b FROM 1) COLLATE utf8mb4_bin FROM t',
  'SELECT SUBSTRING(s, 1) COLLATE utf8mb4_bin FROM t',
  "SELECT JSON_QUOTE(SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin) AS j",
  "SELECT MID('abcdef', 2) COLLATE utf8mb4_bin",
]

// Malformed neighbours: candidate and reference must accept or reject identically.
const MALFORMED = [
  "SELECT SUBSTRING('abc' FROM 1) COLLATE",
  "SELECT SUBSTRING('abc' FROM 1) COLLATE = utf8mb4_bin",
  "SELECT SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin COLLATE utf8mb4_bin",
  'SELECT SUBSTRING(\'abc\' FROM 1) OVER (ORDER BY x)',
  "SELECT SUBSTRING('abc' FROM 1 FOR 2 FOR 3)",
  "SELECT SUBSTRING('abc' FROM 1 FOR 2, 3)",
  "SELECT SUBSTRING((a, b), 1)",
]

const ALL = [...new Set([...suite.statements, ...VARIANTS, ...MALFORMED])]
const OPTIONS: Array<{ database: string, includeLocations?: boolean }> = [
  { database: 'MySQL' },
  { database: 'MySQL', includeLocations: true },
]

function outcome(fn: () => unknown): { ok: true, value: unknown } | { ok: false, name?: string, message?: string } {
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
        assert.equal(JSON.stringify(cand.value), JSON.stringify(ref.value), `output differs from Peggy: ${label}`)
      } else {
        assert.equal(cand.ok, ref.ok, `accept/reject differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.message, ref.ok ? '' : ref.message, `error differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.name, ref.ok ? '' : ref.name, `error class differs: ${label}`)
      }
      checks += 1
    }
  }
}

// Route check: a counted copy of the candidate bundle must show the fast SELECT route, and no
// Peggy call, for every suite statement under astify.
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
const dir = mkdtempSync(path.join(os.tmpdir(), 'substring-collate-'))
const file = path.join(dir, 'counted.mjs')
writeFileSync(file, bundle
  .replace(SELECT_FAST, `        const ${SELECT_VAR} = parseSelectAstOnly(stripped.text);\n        globalThis.__subcoll?.(${SELECT_VAR} === RESTART ? 'select-restart' : 'select-fast');\n        if (${SELECT_VAR} !== RESTART) {`)
  .replace(PEGGY_ASTONLY, `  globalThis.__subcoll?.('peggy-astify');\n${PEGGY_ASTONLY}`))
const mod = (await import(pathToFileURL(file).href)) as { Parser: new () => ParserLike }
rmSync(dir, { recursive: true, force: true })
let events: string[] = []
;(globalThis as unknown as { __subcoll?: (kind: string) => void }).__subcoll = (kind) => { events.push(kind) }
const counted = new mod.Parser()
for (const sql of suite.statements) {
  events = []
  counted.astify(sql, { database: 'MySQL' })
  assert.ok(events.includes('select-fast'), `must take the fast SELECT route: ${sql} saw ${events.join(',') || '(none)'}`)
  assert.ok(!events.includes('peggy-astify'), `must not call Peggy: ${sql} saw ${events.join(',') || '(none)'}`)
}

console.log(`substring-collate: ok (${ALL.length} statements, ${checks} checks)`)

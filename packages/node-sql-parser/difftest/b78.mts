import { referenceParser } from './nested-projection.mts'
// ALTER TABLE and UPDATE forms added to the fast path: ALTER COLUMN SET DEFAULT (expr), ALGORITHM
// and LOCK options, RENAME TO, CHANGE, and two-table UPDATE with no aliases. MODIFY stays declined
// because the scanner reads MODIFY as a split MOD operator. Generated valid inputs and near misses
// are compared with frozen Peggy, using parse and astify, with default and trimQuery:false options.
//
// For every input:
//   - a handled tryFast result must equal the baseline parse exactly, and its `ast` must equal the
//     baseline astify, with key order and undefined preserved;
//   - tryFast must return UNSUPPORTED whenever the baseline throws;
//   - a success, a failure and the same success again on one candidate instance must give equal results;
//   - every handled result must pass the shape guard from types/mysql.d.ts.
// Controls: the generated valid inputs of each implemented form must stay handled, so a decline that
// is too broad fails.
//
// Mismatches are written to bench-results/mismatches/b78-NNN.json and replayed first on the next run.
// Exit 1 on any mismatch or control miss.
//
// Usage (from the package dir, after npm run build): node_modules/.bin/tsx difftest/b78.mts

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'
import { mismatchWriter } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT = mismatchWriter('b78')

const FAST_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(FAST_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown) => unknown
  UNSUPPORTED: symbol
}
interface ParserLike {
  parse(sql: string, opts?: unknown): unknown
  astify(sql: string, opts?: unknown): unknown
}
const { Parser: BaseParser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
const baseline = referenceParser(new BaseParser())
const candidate = new CandParser()

const OPTION_SETS: { name: string, opts: Record<string, unknown> }[] = [
  { name: 'default', opts: { database: 'mysql' } },
  { name: 'notrim', opts: { database: 'mysql', trimQuery: false } },
]
const FAST_OPTS = { includeLocations: false }

// Key-order and undefined preserving encoder. JSON.stringify would drop undefined properties.
function encode(value: unknown): string {
  if (value === undefined) return 'undefined'
  if (typeof value === 'bigint') return `${value}n`
  if (typeof value === 'number' && !Number.isFinite(value)) return String(value)
  if (value === null || typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  const obj = value as Record<string, unknown>
  return `{${Object.keys(obj).map((k) => `${JSON.stringify(k)}:${encode(obj[k])}`).join(',')}}`
}

type Outcome = { ok: true, value: unknown } | { ok: false, error: Record<string, unknown> }
function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as { name?: unknown, message?: unknown, location?: unknown, found?: unknown, expected?: unknown }
    return { ok: false, error: { name: e?.name, message: e?.message, location: e?.location, found: e?.found, expected: e?.expected } }
  }
}

interface Section {
  name: string
  inputs: { sql: string, kind: string }[]
  controls: string[]
}

// ---- ALTER COLUMN col SET DEFAULT (expr)
const TABLES = ['t', 'dd', '`odd name`', 'mydb.t2', 'ob']
const COLUMNS = ['b', 'col_1', '`c`', 'Score']
const DEFAULT_VALUES = ['(1 + 2)', '(NOW())', '(a)', '(\'x\')', '(-1)', '(b * 2)', '(CONCAT(a, \'%\'))', '(1)']
const DEFAULT_SPACING = ['SET DEFAULT', 'set default', 'Set Default', 'SET  DEFAULT', 'SET\tDEFAULT']
const alterDefault: Section = { name: 'alter-set-default-generated', inputs: [], controls: [] }
for (const table of TABLES) {
  for (const col of COLUMNS) {
    for (const value of DEFAULT_VALUES) {
      for (const spacing of DEFAULT_SPACING) {
        const sql = `ALTER TABLE ${table} ALTER COLUMN ${col} ${spacing} ${value}`
        alterDefault.inputs.push({ sql, kind: 'valid' })
        alterDefault.inputs.push({ sql: `${sql};`, kind: 'semicolon' })
      }
    }
  }
}
// Near misses: bare literal (declined), SELECT, qualified column, missing SET, missing value.
for (const sql of [
  'ALTER TABLE t ALTER COLUMN b SET DEFAULT 5',
  "ALTER TABLE t ALTER COLUMN b SET DEFAULT 'yy'",
  'ALTER TABLE t ALTER COLUMN b SET DEFAULT (SELECT 1)',
  'ALTER TABLE t ALTER COLUMN t.b SET DEFAULT (1)',
  'ALTER TABLE t ALTER COLUMN b DROP DEFAULT',
  'ALTER TABLE t ALTER COLUMN b SET DEFAULT',
  'ALTER TABLE t ALTER COLUMN b SET (1)',
  'ALTER TABLE t ALTER COLUMN SET DEFAULT (1)',
  'ALTER TABLE t ALTER b SET DEFAULT (1)',
  'ALTER TABLE t ALTER COLUMN b SET DEFAULT (1) extra',
  'ALTER TABLE t ALTER COLUMN b SET DEFAULT ((1))',
  'ALTER TABLE t ALTER COLUMN b SET DEFAULT (1), ADD COLUMN c INT',
]) {
  alterDefault.inputs.push({ sql, kind: 'near-miss' })
}
alterDefault.controls.push('ALTER TABLE t ALTER COLUMN b SET DEFAULT (1 + 2)')

// ---- ALGORITHM and LOCK options, alone, first, or after an ADD COLUMN item.
const ALGO_VALUES = ['DEFAULT', 'INSTANT', 'INPLACE', 'COPY', 'copy', 'Inplace', 'instant']
const LOCK_VALUES_ALL = ['DEFAULT', 'NONE', 'SHARED', 'EXCLUSIVE', 'none', 'Shared', 'exclusive']
const OPTION_EQUALS = ['=', ' = ', '', ' ']
const alterOptions: Section = { name: 'alter-options-generated', inputs: [], controls: [] }
for (const table of ['t', 'ob', 'mydb.t2']) {
  for (const algo of ALGO_VALUES) {
    for (const eq of OPTION_EQUALS) {
      const opt = `ALGORITHM${eq}${algo}`
      alterOptions.inputs.push({ sql: `ALTER TABLE ${table} ${opt}`, kind: 'valid' })
      alterOptions.inputs.push({ sql: `ALTER TABLE ${table} ${opt}, LOCK${eq}NONE`, kind: 'valid' })
      alterOptions.inputs.push({ sql: `ALTER TABLE ${table} ADD COLUMN c INT, ${opt}`, kind: 'valid' })
      alterOptions.inputs.push({ sql: `ALTER TABLE ${table} ADD c INT, ${opt}, LOCK${eq}SHARED`, kind: 'valid' })
    }
  }
  for (const lock of LOCK_VALUES_ALL) {
    for (const eq of OPTION_EQUALS) {
      const opt = `LOCK${eq}${lock}`
      alterOptions.inputs.push({ sql: `ALTER TABLE ${table} ${opt}`, kind: 'valid' })
      alterOptions.inputs.push({ sql: `ALTER TABLE ${table} DROP COLUMN b, ${opt}`, kind: 'valid' })
      alterOptions.inputs.push({ sql: `ALTER TABLE ${table} ALGORITHM=COPY, ${opt}`, kind: 'valid' })
    }
  }
}
for (const sql of [
  'ALTER TABLE t ALGORITHM=COPYX',
  'ALTER TABLE t ALGORITHM=INPLACE INPLACE',
  'ALTER TABLE t ALGORITHM="COPY"',
  "ALTER TABLE t ALGORITHM='COPY'",
  'ALTER TABLE t ALGORITHM=',
  'ALTER TABLE t ALGORITHM COPY',
  'ALTER TABLE t ALGORITHM=NONE',
  'ALTER TABLE t LOCK=INSTANT',
  'ALTER TABLE t LOCK=INPLACE',
  'ALTER TABLE t ALGORITHM=COPY ADD COLUMN c INT',
  'ALTER TABLE t ADD COLUMN c INT ALGORITHM=COPY',
  'ALTER TABLE t ALGORITHM=COPY, ENGINE=InnoDB',
  'ALTER TABLE t ENGINE=InnoDB ALGORITHM=COPY',
  'ALTER TABLE t LOCK=SHARED, LOCK=NONE',
  'ALTER TABLE t ALGORITHM = COPY,',
]) {
  alterOptions.inputs.push({ sql, kind: 'near-miss' })
}
alterOptions.controls.push('ALTER TABLE t ALGORITHM=COPY', 'ALTER TABLE t LOCK SHARED')

// ---- RENAME TO and RENAME AS, bare and db-qualified targets, alone or in a list.
const RENAME_TARGETS = ['mu_final', 'db2.mu_final', '`odd name`', 'mydb.`t 2`', 'x1', 'Other_T']
const RENAME_WORDS = ['TO', 'to', 'As', 'AS']
const alterRename: Section = { name: 'alter-rename-generated', inputs: [], controls: [] }
for (const table of ['mu', 'mydb.mu', '`odd name`']) {
  for (const word of RENAME_WORDS) {
    for (const target of RENAME_TARGETS) {
      alterRename.inputs.push({ sql: `ALTER TABLE ${table} RENAME ${word} ${target}`, kind: 'valid' })
      alterRename.inputs.push({ sql: `ALTER TABLE ${table} RENAME ${word} ${target};`, kind: 'semicolon' })
      alterRename.inputs.push({ sql: `ALTER TABLE ${table} RENAME ${word} ${target}, ADD COLUMN c INT`, kind: 'valid' })
      alterRename.inputs.push({ sql: `ALTER TABLE ${table} ADD COLUMN c INT, RENAME ${word} ${target}`, kind: 'valid' })
      alterRename.inputs.push({ sql: `ALTER TABLE ${table} RENAME ${word} ${target}, ALGORITHM=INPLACE`, kind: 'valid' })
    }
  }
}
for (const sql of [
  'ALTER TABLE mu RENAME mu_final',
  'ALTER TABLE mu RENAME TO select',
  'ALTER TABLE mu RENAME TO',
  'ALTER TABLE mu RENAME TO a.b.c',
  'ALTER TABLE mu RENAME TO db2.',
  'ALTER TABLE mu RENAME TO mu_final extra',
  'ALTER TABLE mu RENAME TO "mu_final"',
  "ALTER TABLE mu RENAME TO 'mu_final'",
  'ALTER TABLE mu RENAME COLUMN a TO b',
  'ALTER TABLE mu RENAME INDEX a TO b',
  'ALTER TABLE mu RENAME KEY a TO b',
  'ALTER TABLE mu RENAME TO mu_final, RENAME TO mu_other',
  'ALTER TABLE mu RENAME TO mu_final;',
]) {
  alterRename.inputs.push({ sql, kind: 'near-miss' })
}
alterRename.controls.push('ALTER TABLE mu RENAME TO mu_final', 'ALTER TABLE mydb.mu RENAME AS db2.mu_final')

// ---- CHANGE [COLUMN] old new definition [FIRST | AFTER col]
const CHANGE_DEFS = ['INT', 'INT NOT NULL', "VARCHAR(10) NOT NULL DEFAULT 'x'", 'BIGINT UNSIGNED', 'DECIMAL(10, 2)']
const CHANGE_POS = ['', ' FIRST', ' AFTER id', ' after `id`', ' First']
const alterChange: Section = { name: 'alter-change-generated', inputs: [], controls: [] }
for (const table of ['mu', 'mydb.mu']) {
  for (const kw of ['CHANGE', 'change', 'CHANGE COLUMN', 'change column']) {
    for (const oldName of ['b', '`old col`', 'Score']) {
      for (const newName of ['bb', 'new_1', '`c`']) {
        for (const def of CHANGE_DEFS) {
          for (const pos of CHANGE_POS) {
            alterChange.inputs.push({ sql: `ALTER TABLE ${table} ${kw} ${oldName} ${newName} ${def}${pos}`, kind: 'valid' })
          }
        }
      }
    }
  }
}
for (const sql of [
  'ALTER TABLE mu CHANGE b bb',
  'ALTER TABLE mu CHANGE t.b bb INT',
  'ALTER TABLE mu CHANGE b t.bb INT',
  'ALTER TABLE mu CHANGE COLUMN INT bb INT',
  'ALTER TABLE mu CHANGE b bb INT AFTER t.id',
  'ALTER TABLE mu CHANGE b bb INT AFTER',
  'ALTER TABLE mu CHANGE b bb INT FIRST extra',
  'ALTER TABLE mu CHANGE b bb INT,',
  'ALTER TABLE mu CHANGE b bb INT ALGORITHM=COPY',
  'ALTER TABLE mu CHANGE b bb FOO',
  'ALTER TABLE mu CHANGE b bb INT, CHANGE c d INT',
]) {
  alterChange.inputs.push({ sql, kind: 'near-miss' })
}
alterChange.controls.push('ALTER TABLE mu CHANGE b bb INT', 'ALTER TABLE mu CHANGE COLUMN b bb INT FIRST')

// Two-table UPDATE with no aliases: `UPDATE t, u SET ...`. Each SET qualifier is one of the tables.
const MULTI_TABLES = ['t, u', 't, dd', 'ob, t', 't, u, dd', '`odd name`, t', 'mydb.t2, t']
const MULTI_SETS = ['col = 1', 'b = NOW()', 't.col = 1', 'col = \'x\'', 'Score = col_1', 'col = (a), b = 2', 'col = (b * 2)', 'col = -1', 'b = b + 1']
const MULTI_WHERES = ['', ' WHERE id = 2', ' WHERE t.id = u.id AND t.id = 2', ' where b > 0']
const updateMulti: Section = { name: 'update-multi-table-generated', inputs: [], controls: [] }
for (const tables of MULTI_TABLES) {
  for (const set of MULTI_SETS) {
    for (const where of MULTI_WHERES) {
      updateMulti.inputs.push({ sql: `UPDATE ${tables} SET ${set}${where}`, kind: 'valid' })
    }
  }
}
for (const sql of [
  'UPDATE t, u SET t.col = 1 ORDER BY t.col',
  'UPDATE t, u SET t.col = 1 LIMIT 1',
  'UPDATE t AS x, u SET x.col = 1',
  'UPDATE t x, u SET x.col = 1',
  'UPDATE t, t SET col = 1',
  'UPDATE t, u SET v.col = 1',
  'UPDATE t, u SET t.col = 1 t.col = 2',
  'UPDATE t, u',
  'UPDATE t, u SET col = 1,',
  'UPDATE LOW_PRIORITY t, u SET col = 1',
  'UPDATE t JOIN u ON t.id = u.id SET t.col = 1',
  'UPDATE t, (SELECT 1 AS id) AS d SET t.col = 1',
  'UPDATE t, u SET t.col = 1;',
]) {
  updateMulti.inputs.push({ sql, kind: 'near-miss' })
}
for (const sql of ['UPDATE t, u SET col = 1', 'UPDATE t, u SET t.col = u.b + 1 WHERE t.id = u.id']) {
  updateMulti.inputs.push({ sql, kind: 'valid' })
  updateMulti.controls.push(sql)
}


const SECTIONS: Section[] = [alterDefault, alterOptions, alterRename, alterChange, updateMulti]

interface Problem { sql: string, kind: string, detail: string }
const problems: Problem[] = []
let handled = 0
let declined = 0
let controlMisses = 0
const prefix = 'b78'

function check(sql: string, kind: string): boolean {
  let baselineThrew = false
  for (const { opts } of OPTION_SETS) {
    for (const api of ['parse', 'astify'] as const) {
      const basRes = run(() => baseline[api](sql, opts))
      const candRes = run(() => candidate[api](sql, opts))
      if (!basRes.ok) baselineThrew = true
      if (encode(candRes) !== encode(basRes)) {
        problems.push({ sql, kind: `${api}-${opts.trimQuery === false ? 'notrim' : 'default'}`, detail: 'candidate public result differs from baseline' })
      }
    }
  }
  // Success, failure, then the same success again on one candidate instance: state must not leak.
  const first = encode(run(() => candidate.parse(sql, OPTION_SETS[0].opts)))
  run(() => candidate.parse('ALTER TABLE t ALTER COLUMN b SET DEFAULT (1) extra', OPTION_SETS[0].opts))
  const again = encode(run(() => candidate.parse(sql, OPTION_SETS[0].opts)))
  if (first !== again) problems.push({ sql, kind: 'reused-instance', detail: 'second parse after a failure differs' })

  const fast = run(() => tryFast(sql, FAST_OPTS))
  if (!fast.ok) {
    problems.push({ sql, kind: 'tryFast-threw', detail: String((fast.error as { message?: unknown }).message) })
    return false
  }
  if (fast.value === UNSUPPORTED) {
    declined += 1
    return false
  }
  handled += 1
  if (baselineThrew) {
    problems.push({ sql, kind: 'fast-handled-peggy-rejects', detail: 'tryFast returned a result for input Peggy rejects' })
    return true
  }
  const basParse = run(() => baseline.parse(sql, OPTION_SETS[1].opts))
  const basAstify = run(() => baseline.astify(sql, OPTION_SETS[1].opts))
  if (encode(fast.value) !== encode(basParse.ok ? basParse.value : undefined)) {
    problems.push({ sql, kind: 'fast-parse-value', detail: 'tryFast result differs from baseline parse' })
  }
  const ast = (fast.value as { ast?: unknown }).ast
  if (encode(ast) !== encode(basAstify.ok ? basAstify.value : undefined)) {
    problems.push({ sql, kind: 'fast-astify-value', detail: 'tryFast ast differs from baseline astify' })
  }
  return true
}

const saved = fs.readdirSync(REGRESSIONS).filter((f) => new RegExp(`^${prefix}-\\d+\\.json$`).test(f)).sort()
for (const file of saved) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, file), 'utf8')) as { sql: string }
  check(sql, 'regression')
}

for (const section of SECTIONS) {
  const handledHere = new Set<string>()
  let sectionHandled = 0
  for (const { sql, kind } of section.inputs) {
    if (check(sql, kind)) {
      sectionHandled += 1
      handledHere.add(sql)
    }
  }
  for (const control of section.controls) {
    if (!handledHere.has(control)) {
      controlMisses += 1
      console.log(`[${section.name}] control declined: ${JSON.stringify(control)}`)
    }
  }
  console.log(`[${section.name}] inputs: ${section.inputs.length}, handled: ${sectionHandled}`)
}

if (problems.length > 0) {
  const seen = new Set<string>()
  let n = saved.length
  for (const p of problems) {
    if (seen.has(p.sql)) continue
    seen.add(p.sql)
    n += 1
    const file = path.join(OUT.dir(), `${prefix}-${String(n).padStart(3, '0')}.json`)
    OUT.write(path.basename(file), `${JSON.stringify({ sql: p.sql, kind: p.kind, detail: p.detail }, null, 2)}\n`)
    console.log(`MISMATCH [${p.kind}] ${JSON.stringify(p.sql)}\n  ${p.detail}`)
  }
}

console.log(`handled by fast path: ${handled}, declined: ${declined}, mismatches: ${problems.length}, control misses: ${controlMisses}`)
if (problems.length > 0 || controlMisses > 0) process.exit(1)
console.log('ok')

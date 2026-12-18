import { referenceParser } from './nested-projection.mts'
// ALTER TABLE, OPTIMIZE TABLE and DESC/DESCRIBE for production 1 of the MySQL fast path.
//
// The fast path handles ALTER TABLE with one or more ADD [COLUMN] column_definition [FIRST | AFTER
// col] or DROP COLUMN col items, OPTIMIZE [NO_WRITE_TO_BINLOG | LOCAL] TABLE t [, t]*, and DESC or
// DESCRIBE t [col]. Every other ALTER action, a qualified or quoted name in a position the baseline
// does not accept, and a trailing token all decline.
//
// For every input:
//   - parse() and astify() on the candidate public Parser must equal the frozen baseline, including
//     error name, message, location, found and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
//   - A handled tryFast result must deep-equal the baseline parse and astify, with key order and
//     undefined-vs-missing preserved.
// On every 4th input, it also runs success -> failure -> success on one candidate Parser instance and
// checks that a mutated returned object does not change a later parse.
//
// Mismatches are minimized and written to difftest/regressions/b48-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when ALTER, OPTIMIZE and DESC are not each
// hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b48.mts [--seed=N]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260422
if (!Number.isInteger(SEED)) {
  console.error(`invalid --seed: ${seedArg}`)
  process.exit(2)
}
console.log(`seed: ${SEED}`)

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown) => unknown
  UNSUPPORTED: symbol
}
type ParserLike = { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
const baseline = referenceParser(new Parser())
// One candidate instance is shared by every input, so state carried between calls is tested too.
const candParser = new CandParser()
const PARSE_OPTS = { database: 'mysql', trimQuery: false }
const candOpts = { includeLocations: false }

function encode(value: any): string {
  if (value === undefined) return '"<undefined>"'
  if (value === null) return 'null'
  if (typeof value === 'bigint') return `{"$bigint":"${value.toString()}"}`
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '{"$num":"-0"}'
    return `{"$num":${JSON.stringify(String(value))}}`
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  if (typeof value === 'object') {
    const parts = Object.keys(value).map((key) => `${JSON.stringify(key)}:${encode(value[key])}`)
    return `{${parts.join(',')}}`
  }
  return `"<${typeof value}>"`
}

function firstDiff(a: any, b: any, where = '$'): string | null {
  if (encode(a) === encode(b)) return null
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return where
  if (Array.isArray(a) !== Array.isArray(b)) return where
  const keysA = Object.keys(a)
  const keysB = Object.keys(b)
  if (keysA.length !== keysB.length || keysA.some((key, idx) => key !== keysB[idx])) return `${where}(keys)`
  for (const key of keysA) {
    const diff = firstDiff(a[key], b[key], `${where}.${key}`)
    if (diff) return diff
  }
  return where
}

type Outcome = { ok: true, value: unknown } | { ok: false, error: Record<string, unknown> }

function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as Record<string, unknown>
    return {
      ok: false,
      error: { name: e?.name, message: e?.message, location: e?.location, found: e?.found, expected: e?.expected },
    }
  }
}

interface Problem { kind: string, detail: string }

function compare(label: string, base: Outcome, cand: Outcome): Problem | null {
  if (base.ok !== cand.ok) {
    return {
      kind: `${label}-outcome`,
      detail: `baseline ${base.ok ? 'returns' : 'throws'}, candidate ${cand.ok ? 'returns' : 'throws'}`,
    }
  }
  if (base.ok && cand.ok) {
    const diff = firstDiff(base.value, cand.value)
    return diff ? { kind: `${label}-value`, detail: diff } : null
  }
  if (!base.ok && !cand.ok) {
    const diff = firstDiff(base.error, cand.error)
    return diff ? { kind: `${label}-error`, detail: diff } : null
  }
  return null
}

function mutateParseResult(value: unknown): void {
  if (!value || typeof value !== 'object') return
  const obj = value as { tableList?: unknown, columnList?: unknown, ast?: unknown }
  if (Array.isArray(obj.tableList)) obj.tableList.push('mutated')
  if (Array.isArray(obj.columnList)) obj.columnList.push('mutated')
  if (obj.ast && typeof obj.ast === 'object' && !Array.isArray(obj.ast)) {
    (obj.ast as { type?: unknown }).type = 'mutated'
  }
}

// Runs every check for one input. `deep` adds the sequence and mutation checks.
function check(sql: string, deep: boolean): { problems: Problem[], fastHit: boolean } {
  const problems: Problem[] = []
  const add = (problem: Problem | null) => {
    if (problem) problems.push(problem)
  }

  const basParse = run(() => baseline.parse(sql, PARSE_OPTS))
  const basAstify = run(() => baseline.astify(sql, PARSE_OPTS))
  add(compare('parse', basParse, run(() => candParser.parse(sql, PARSE_OPTS))))
  add(compare('astify', basAstify, run(() => candParser.astify(sql, PARSE_OPTS))))

  const fastOut = run(() => tryFast(sql, candOpts))
  if (!fastOut.ok) {
    add({ kind: 'tryFast-threw', detail: String(fastOut.error.message) })
    return { problems, fastHit: false }
  }
  const fastHit = fastOut.value !== UNSUPPORTED
  const baselineOk = basParse.ok && basAstify.ok
  if (!baselineOk && fastHit) {
    add({ kind: 'fast-handled-baseline-throws', detail: 'tryFast returned a result' })
  }
  if (baselineOk && fastHit) {
    const parseDiff = firstDiff(fastOut.value, basParse.ok ? basParse.value : undefined)
    if (parseDiff) add({ kind: 'fast-parse-value', detail: parseDiff })
    const astDiff = firstDiff((fastOut.value as { ast: unknown }).ast, basAstify.ok ? basAstify.value : undefined)
    if (astDiff) add({ kind: 'fast-astify-value', detail: `ast${astDiff.slice(1)}` })
  }

  if (deep && basParse.ok) {
    const first = run(() => candParser.parse(sql, PARSE_OPTS))
    add(compare('sequence-first', basParse, first))
    const suffixBase = run(() => baseline.parse(`${sql} FROM (`, PARSE_OPTS))
    const suffixCand = run(() => candParser.parse(`${sql} FROM (`, PARSE_OPTS))
    add(compare('suffix-parse', suffixBase, suffixCand))
    add(compare('sequence-second', first, run(() => candParser.parse(sql, PARSE_OPTS))))

    const victim = run(() => candParser.parse(sql, PARSE_OPTS))
    if (victim.ok) mutateParseResult(victim.value)
    add(compare('mutation-reparse', basParse, run(() => candParser.parse(sql, PARSE_OPTS))))
    if (fastHit) {
      const fastVictim = run(() => tryFast(sql, candOpts))
      if (fastVictim.ok) mutateParseResult(fastVictim.value)
      add(compare('fast-mutation-reparse', basParse, run(() => tryFast(sql, candOpts))))
    }
  }
  return { problems, fastHit }
}

// Deterministic PRNG (mulberry32). The seed is logged above.
let rngState = SEED >>> 0
function rng(): number {
  rngState = (rngState + 0x6d2b79f5) >>> 0
  let t = rngState
  t = Math.imul(t ^ (t >>> 15), t | 1)
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296
}
function pick<T>(list: readonly T[]): T {
  return list[Math.floor(rng() * list.length)]
}
function casify(text: string): string {
  const style = pick(['upper', 'lower', 'title', 'mixed'])
  if (style === 'upper') return text.toUpperCase()
  if (style === 'lower') return text.toLowerCase()
  if (style === 'title') return text[0].toUpperCase() + text.slice(1).toLowerCase()
  return [...text].map((ch) => (rng() < 0.5 ? ch.toUpperCase() : ch.toLowerCase())).join('')
}

// ALTER TABLE. Column names and types are drawn from lists that include reserved words, suffix-probe
// words and types the create-table grammar may decline.
const TABLE_NAMES = ['t', 't', 'db.t', '`t`', '`db`.`t`', 't1', 'dual_t', 'select', '1t', '_t1', 'T', 'db.`t`', 'x.y.z', "'t'", '@v']
const COL_NAMES = ['a', 'id', 'b', 'c', 'name', 'val', '`select`', 'COLUMNx', 'x_1', 'dual_t', '`a b`', 'select', 'COLUMN', 't.a', 'a.b']
const TYPES = [
  'INT', 'BIGINT', 'SMALLINT', 'TINYINT', 'VARCHAR(10)', 'CHAR(3)', 'DECIMAL(10,2)', 'DATETIME', 'DATETIME(0)',
  'TIMESTAMP', 'TEXT', 'JSON', 'DATE', 'DOUBLE', 'BIT(4)', 'INT UNSIGNED', 'BIGINT UNSIGNED ZEROFILL', 'INTx',
  'FLOAT(7,4)', "ENUM('a','b')", 'BOOLEAN', 'VARCHAR(10) CHARACTER SET utf8mb4',
]
const OPTIONS = [
  'NOT NULL', 'NULL', 'DEFAULT 1', "DEFAULT 'x'", 'DEFAULT NULL', 'PRIMARY KEY', 'UNIQUE', 'UNIQUE KEY',
  'AUTO_INCREMENT', "COMMENT 'x'", 'DEFAULT -1', 'DEFAULT 1.5', 'KEY',
]
const OTHER_ITEMS = [
  'MODIFY a INT', 'MODIFY COLUMN a INT', 'ADD INDEX i (a)', 'ADD KEY k (a)', 'ADD UNIQUE u (a)',
  'ADD PRIMARY KEY (a)', 'ADD CONSTRAINT c PRIMARY KEY (a)', 'RENAME TO u', 'RENAME COLUMN a TO b',
  'CHANGE COLUMN a b INT', 'ALTER COLUMN a SET DEFAULT 1', 'ALGORITHM=INPLACE', 'ENGINE=InnoDB',
  'AUTO_INCREMENT=5', "COMMENT='x'", 'DISABLE KEYS', 'ENABLE KEYS', 'CONVERT TO CHARACTER SET utf8mb4',
  'ORDER BY a', 'FORCE',
]
const DROP_ITEMS = [
  'DROP COLUMN b', 'drop column c', 'DROP b', 'DROP COLUMN `a b`', 'DROP COLUMN b.c', 'DROP COLUMN select',
  'DROP COLUMN b, DROP COLUMN c',
]
const TAILS = ['', '', '', '', ';', ' ', '\n', ' /* c */', ' -- c', ' WHERE a', ' ,']

function makeColumnDef(): string {
  const count = rng() < 0.5 ? 0 : rng() < 0.8 ? 1 : 2
  let text = `${pick(COL_NAMES)} ${casify(pick(TYPES))}`
  for (let idx = 0; idx < count; idx += 1) text += ` ${casify(pick(OPTIONS))}`
  return text
}

function makeAlterItem(): string {
  const r = rng()
  if (r < 0.6) {
    const colKw = pick(['', 'COLUMN ', 'column ', 'Column '])
    const suffix = pick(['', '', '', ' FIRST', ' first', ' AFTER b', ' AFTER `b`', ' AFTER t.b', ' AFTER c', ' after b'])
    return `${casify('ADD')} ${colKw}${makeColumnDef()}${suffix}`
  }
  if (r < 0.8) return pick(DROP_ITEMS)
  return pick(OTHER_ITEMS)
}

function makeAlter(): string {
  const count = rng() < 0.7 ? 1 : rng() < 0.8 ? 2 : 3
  const items: string[] = []
  for (let idx = 0; idx < count; idx += 1) items.push(makeAlterItem())
  return `${casify('ALTER')} ${casify('TABLE')} ${pick(TABLE_NAMES)} ${items.join(', ')}${pick(TAILS)}`
}

// OPTIMIZE. The modifier is optional and some spellings use a suffixed word that the baseline splits.
const OPT_MOD = ['', '', '', 'NO_WRITE_TO_BINLOG ', 'LOCAL ', 'local ', 'no_write_to_binlog ', 'NO_WRITE_TO_BINLOGx ', 'LOCALx ']
function makeOptimize(): string {
  const count = rng() < 0.7 ? 1 : rng() < 0.7 ? 2 : 3
  const tables: string[] = []
  for (let idx = 0; idx < count; idx += 1) tables.push(pick(TABLE_NAMES))
  const space = pick([' ', ' ', '  ', ''])
  return `${casify('OPTIMIZE')} ${pick(OPT_MOD)}${casify('TABLE')}${space}${tables.join(', ')}${pick(TAILS)}`
}

// DESC and DESCRIBE. The column is optional. The list includes the literal words and quoted forms
// that the fast path declines, and bare words the baseline accepts.
const DESC_COLS = [
  '', '', 'c', '`c`', 'a.b', "'c'", '"c"', "'it''s'", 'NULL', 'select', '1', 'c d', 'TRUE', "'a\\\\b'", 'x',
  '`a b`', '_c', 'COLUMNx', 'a.`b`', "'c' 'd'",
]
function makeDesc(): string {
  const verb = casify(pick(['DESC', 'DESCRIBE', 'DESC', 'DESCRIBE']))
  const col = pick(DESC_COLS)
  return `${verb} ${pick(TABLE_NAMES)}${col ? ` ${col}` : ''}${pick(TAILS)}`
}

// Fixed inputs. Controls must hit the fast path. Boundary inputs and suffix probes must match the
// baseline, or decline when the baseline splits the word.
const REQUIRED_CONTROLS = [
  'ALTER TABLE t ADD COLUMN a INT',
  'ALTER TABLE t ADD a INT',
  'ALTER TABLE t ADD COLUMN a INT FIRST',
  'ALTER TABLE t ADD COLUMN a INT AFTER b',
  'ALTER TABLE t ADD COLUMN a INT, ADD COLUMN b INT',
  'ALTER TABLE t DROP COLUMN b',
  "ALTER TABLE db.t ADD COLUMN a VARCHAR(10) NOT NULL DEFAULT 'x'",
  'OPTIMIZE TABLE t1, t2',
  'OPTIMIZE NO_WRITE_TO_BINLOG TABLE t',
  'OPTIMIZE LOCAL TABLE t',
  'DESC t',
  'DESCRIBE t c',
  'DESC db.t',
  "DESC t 'c'",
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'ALTER TABLE t ADD COLUMN a INT NOT NULL DEFAULT 1',
  'ALTER TABLE t ADD COLUMN a INT PRIMARY KEY',
  'ALTER TABLE t ADD COLUMN `select` INT',
  'ALTER TABLE t ADD COLUMN a INT AFTER `b`',
  'ALTER TABLE t ADD COLUMN a INT AFTER t.b',
  'ALTER TABLE t DROP COLUMN b, DROP COLUMN c',
  'ALTER TABLE 1t ADD COLUMN a INT',
  'ALTER TABLE dual_t ADD COLUMN a INT',
  'OPTIMIZE TABLE db.t, `t2`',
  'OPTIMIZE TABLE `db`.`t`',
  'OPTIMIZE TABLE t, t',
  'DESCRIBE t `c`',
  'DESC t NULL',
  'DESC t a.b',
  'DESC `db`.`t`',
  'DESC `select`',
]
const FIXED_BOUNDARY = [
  'ALTER TABLE t ADD COLUMN a INT ENGINE=InnoDB',
  'ALTER TABLE t ADD COLUMN a INT AFTER b AFTER c',
  'ALTER TABLE select ADD COLUMN a INT',
  'ALTER TABLE t ADD COLUMN select INT',
  'ALTER TABLE t ADD COLUMNx INT',
  'ALTER TABLE t ADD COLUMN COLUMN INT',
  'ALTER TABLE t ADD COLUMN a INTx',
  'ALTER TABLE t ADD COLUMN a INT FIRSTx',
  'ALTER TABLE t ADD COLUMN a INT AFTERx b',
  'ALTER TABLE t ADD COLUMN a INT;',
  'ALTER TABLE t ADD COLUMN a INT, ENGINE=InnoDB',
  'ALTER TABLE t ALGORITHM=INPLACE, ADD COLUMN a INT',
  'ALTER TABLE t ADD INDEX i (a)',
  'ALTER TABLE t RENAME TO u',
  'ALTER TABLE t MODIFY a INT',
  'ALTER TABLE t MODIFY COLUMN a INT',
  'ALTER TABLE t DROP b',
  'ALTER TABLE t DROP COLUMN b.c',
  'ALTER TABLE t DROP COLUMN select',
  'ALTER TABLE t',
  'ALTER TABLE t ADD COLUMN a INT, ADD COLUMN b INT AFTER a',
  'OPTIMIZE TABLE t WHERE a',
  'OPTIMIZE TABLE t,',
  'OPTIMIZE TABLE select',
  'OPTIMIZE TABLEx t',
  'OPTIMIZE NO_WRITE_TO_BINLOGx TABLE t',
  'OPTIMIZE LOCALx TABLE t',
  'OPTIMIZE TABLE dual_t',
  'OPTIMIZE TABLE 1t, _t1',
  'OPTIMIZE TABLE t1 t2',
  'DESC select',
  'DESC t select',
  'DESC t a.b.c',
  "DESC t 'it''s'",
  'DESC t c d',
  'DESC 1t',
  'DESC t 1',
  'DESCt',
  'DESC t x y',
  'DESC `db`.`t`.`x`',
  'DESC dual_t',
  'DESC t "c"',
  'DESC t c;',
  'DESC t TRUE',
  'DESCRIBE t `c` x',
]
// Keyword-plus-letters and keyword-plus-digit suffixes after each keyword. The baseline splits some of
// these and throws on others, and the fast path must match both.
const SUFFIXES = ['d', 'x', '_x', '1', 'binaryd', ' d', 'ds', 'ax']
const SUFFIX_TEMPLATES = [
  'ALTER TABLE t ADD COLUMN a INT{s}',
  'ALTER TABLE t ADD COLUMN a{s} INT',
  'ALTER TABLE t ADD{s} COLUMN a INT',
  'ALTER TABLE t DROP COLUMN a{s}',
  'ALTER{s} TABLE t DROP COLUMN a',
  'OPTIMIZE TABLE t{s}',
  'OPTIMIZE{s} TABLE t',
  'OPTIMIZE LOCAL{s} TABLE t',
  'DESC t{s}',
  'DESC{s} t',
  'DESC t c{s}',
  'DESCRIBE{s} t',
]
const SUFFIX_INPUTS = SUFFIX_TEMPLATES.flatMap((tpl) => SUFFIXES.map((s) => tpl.replace('{s}', s)))

const TOTAL_LIMIT = 2600
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')

// Saved regressions (difftest/regressions/b48-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b48-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
const fixedCount = inputs.size

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'alter', target: 1100, make: makeAlter },
  { name: 'optimize', target: 600, make: makeOptimize },
  { name: 'desc', target: 650, make: makeDesc },
]
const generatedPerContext = new Map<string, number>()
for (const gen of GENERATORS) {
  let added = 0
  for (let attempt = 0; added < gen.target && attempt < gen.target * 20; attempt += 1) {
    if (inputs.size >= TOTAL_LIMIT) break
    const sql = gen.make()
    if (inputs.has(sql)) continue
    inputs.set(sql, gen.name)
    added += 1
  }
  generatedPerContext.set(gen.name, added)
}
const generatedCount = [...generatedPerContext.values()].reduce((sum, n) => sum + n, 0)

interface Failure { sql: string, context: string, problems: Problem[] }
const failures: Failure[] = []
const stats = new Map<string, { total: number, hits: number }>()
const controlHit = new Map<string, boolean>()
let totalHits = 0
const familyHits = { alter: 0, optimize: 0, desc: 0 }
let deepChecked = 0
let index = 0
for (const [sql, context] of inputs) {
  const deep = index % 4 === 0
  index += 1
  if (deep) deepChecked += 1
  const { problems, fastHit } = check(sql, deep)
  const stat = stats.get(context) ?? { total: 0, hits: 0 }
  stat.total += 1
  if (fastHit) {
    stat.hits += 1
    totalHits += 1
    if (/^\s*ALTER\b/i.test(sql)) familyHits.alter += 1
    if (/^\s*OPTIMIZE\b/i.test(sql)) familyHits.optimize += 1
    if (/^\s*DESC(RIBE)?\b/i.test(sql)) familyHits.desc += 1
  }
  stats.set(context, stat)
  if (context === 'control') controlHit.set(sql, fastHit)
  if (problems.length > 0) failures.push({ sql, context, problems })
}

// Greedy character-deletion minimizer. It keeps a deletion only when the same problem kind still appears.
function minimize(sql: string, kind: string): string {
  let cur = sql
  let budget = 4000
  let progressed = true
  while (progressed && budget > 0) {
    progressed = false
    for (let idx = 0; idx < cur.length && budget > 0; idx += 1) {
      const candidate = cur.slice(0, idx) + cur.slice(idx + 1)
      budget -= 1
      if (check(candidate, true).problems.some((problem) => problem.kind === kind)) {
        cur = candidate
        progressed = true
        idx -= 1
      }
    }
  }
  return cur
}

const minimizedSeen = new Map<string, number>()
const writtenFiles: string[] = []
if (failures.length > 0) fs.mkdirSync(REGRESSIONS, { recursive: true })
for (const failure of failures.slice(0, 50)) {
  const minimal = minimize(failure.sql, failure.problems[0].kind)
  if (minimizedSeen.has(minimal) || SAVED.includes(minimal)) continue
  const minimalProblems = check(minimal, true).problems
  let number = minimizedSeen.size + 1
  for (; fs.existsSync(path.join(REGRESSIONS, `b48-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b48-${String(number).padStart(3, '0')}.json`)
  fs.writeFileSync(file, `${JSON.stringify({
    seed: SEED,
    context: failure.context,
    original: failure.sql,
    sql: minimal,
    problems: minimalProblems,
  }, null, 2)}\n`)
  writtenFiles.push(file)
}

const CONTEXT_ORDER = [...GENERATORS.map((gen) => gen.name), 'control', 'fixed', 'saved', 'suffix']
console.log(`inputs:              ${inputs.size} (generated ${generatedCount}, fixed ${fixedCount})`)
console.log(`deep-checked:        ${deepChecked} (every 4th input: success/failure/success, mutation)`)
console.log('fast hits per context:')
for (const name of CONTEXT_ORDER) {
  const stat = stats.get(name) ?? { total: 0, hits: 0 }
  console.log(`  ${name.padEnd(22)} ${String(stat.hits).padStart(5)} / ${stat.total}`)
}
console.log(`total fast hits:     ${totalHits}`)
console.log(`  ALTER:             ${familyHits.alter}`)
console.log(`  OPTIMIZE:          ${familyHits.optimize}`)
console.log(`  DESC/DESCRIBE:     ${familyHits.desc}`)
console.log('controls:')
for (const sql of CONTROLS) console.log(`  ${controlHit.get(sql) ? 'hit ' : 'miss'} ${sql}`)
console.log(`mismatching inputs:  ${failures.length}`)
console.log(`distinct minimized:  ${minimizedSeen.size}`)
for (const failure of failures.slice(0, 20)) {
  const first = failure.problems[0]
  console.log(`FAIL seed=${SEED} context=${failure.context} ${first.kind} at ${first.detail}`)
  console.log(`  sql: ${JSON.stringify(failure.sql)}`)
}
for (const file of writtenFiles) console.log(`wrote ${file}`)

const missingControls = REQUIRED_CONTROLS.filter((sql) => controlHit.get(sql) !== true)
if (missingControls.length > 0) console.log(`required controls not on fast path: ${JSON.stringify(missingControls)}`)
if (totalHits === 0) console.log('no input hit the fast path')
if (familyHits.alter === 0) console.log('no fast hits with ALTER')
if (familyHits.optimize === 0) console.log('no fast hits with OPTIMIZE')
if (familyHits.desc === 0) console.log('no fast hits with DESC')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  familyHits.alter > 0 && familyHits.optimize > 0 && familyHits.desc > 0
process.exit(ok ? 0 : 1)

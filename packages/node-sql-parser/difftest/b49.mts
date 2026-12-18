import { referenceParser } from './nested-projection.mts'
// CREATE TABLE gaps for production 2 of the MySQL fast path.
//
// The fast path adds these to CREATE TABLE t (...) [table options]:
//   - column types DATETIME(n) with n 0 through 6
//   - DEFAULT NULL, DEFAULT CURRENT_TIMESTAMP (no parentheses), signed and decimal numbers
//   - column options CHARACTER SET name, COLLATE name, COMMENT 'text', ON UPDATE CURRENT_TIMESTAMP[(n)]
//   - table items KEY [name] (cols), UNIQUE [KEY] [name] (cols)
//   - table options AUTO_INCREMENT [=] n and ENGINE [=] name, separated by optional commas
// Every other form declines. That includes `(...) AS SELECT` after a column list, IGNORE and REPLACE,
// DEFAULT with a function call, and the key forms with ordering or index types.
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
// Mismatches are minimized and written to difftest/regressions/b49-NNN.json. The script exits 1 on any
// mismatch, when a required control misses the fast path, or when column, table-option and key forms
// are not each hit at least once.
//
// Usage (from the package dir): node_modules/.bin/tsx difftest/b49.mts [--seed=N]

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')
const startedAt = Date.now()

const seedArg = process.argv.find((arg) => arg.startsWith('--seed='))
const SEED = seedArg ? Number(seedArg.slice('--seed='.length)) : 20260423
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

// Column definitions. Names and types include reserved words, suffix-probe words and types the
// fast path declines, so both sides of the boundary are exercised.
const COL_NAMES = ['a', 'id', 'b', 'name', '`select`', 'x_1', 'COLUMNx', '`a b`', 'select', 'key']
const TYPES = [
  'INT', 'INT NOT NULL', 'DATETIME', 'DATETIME(0)', 'DATETIME(3)', 'DATETIME(6)', 'DATETIME(7)',
  'TIMESTAMP(2)', 'VARCHAR(10)', 'VARCHAR(10) CHARACTER SET utf8mb4', 'TEXT', 'DECIMAL(5,2)', 'BIGINT',
  'DATETIMEx', 'INTx',
]
const DEFAULTS = [
  'DEFAULT 1', 'DEFAULT -1', 'DEFAULT 1.5', 'DEFAULT -1.5', "DEFAULT 'x'", 'DEFAULT NULL',
  'DEFAULT CURRENT_TIMESTAMP', 'DEFAULT CURRENT_TIMESTAMP(3)', 'DEFAULT current_timestamp', 'DEFAULT (1+1)',
  'DEFAULT 1e3', 'DEFAULT +1', 'DEFAULT NULLx',
]
const OPTIONS = [
  'NOT NULL', 'NULL', 'PRIMARY KEY', 'UNIQUE', 'UNIQUE KEY', 'AUTO_INCREMENT',
  'CHARACTER SET utf8mb4', 'CHARACTER SET UTF8MB4', 'CHARACTER SET utf8mb4x', 'CHARACTER utf8mb4',
  'COLLATE utf8mb4_bin', 'COLLATE utf8mb4_bin COLLATE utf8mb4_bin', 'COLLATE `utf8mb4_bin`',
  "COMMENT 'x'", "COMMENT 'it''s'", 'COMMENT x',
  'ON UPDATE CURRENT_TIMESTAMP', 'ON UPDATE CURRENT_TIMESTAMP(0)', 'ON UPDATE CURRENT_TIMESTAMP(6)',
  'ON UPDATE CURRENT_TIMESTAMP(7)', 'on update current_timestamp', 'ON UPDATE NOW()', 'ON UPDATE CURRENT_TIMESTAMPx',
  'FIRST', 'AFTER b',
]
const TABLE_ITEMS = [
  'KEY k (a)', 'KEY (a, b)', 'KEY k (a) USING BTREE', 'KEY k (a DESC)', 'KEY `k` (`a`)', 'KEY k ()',
  'UNIQUE (a)', 'UNIQUE k (a)', 'UNIQUE KEY (a)', 'UNIQUE KEY u (a, b)', 'UNIQUE u (a) USING HASH',
  'UNIQUE INDEX i (a)', 'KEYx (a)', 'UNIQUEx (a)',
]
const TABLE_OPTIONS = [
  'AUTO_INCREMENT=5', 'AUTO_INCREMENT 5', 'AUTO_INCREMENT=0', 'AUTO_INCREMENT=05', 'AUTO_INCREMENT=1234567890',
  'AUTO_INCREMENT=-1', 'AUTO_INCREMENT=1.5', 'AUTO_INCREMENT=x', 'AUTO_INCREMENTx=5',
  'ENGINE=InnoDB', 'ENGINE InnoDB', 'ENGINE=`InnoDB`', 'ENGINE=select', 'ENGINE=',
  'ENGINE=InnoDB, AUTO_INCREMENT=5', 'AUTO_INCREMENT=5 ENGINE=InnoDB', 'AUTO_INCREMENT=5, AUTO_INCREMENT=6',
  'COMMENT=\'x\'', 'CHARSET=utf8mb4', 'ROW_FORMAT=DYNAMIC',
]
const TABLE_NAMES = ['t', 't1', 'db.t', '`t`', 'select', '1t', 'dual_t']
const TAILS = ['', '', '', '', ';', ' ', ' /* c */', ' -- c', ' FROM x', ' AS SELECT 1', ',']

function makeColumn(): string {
  const count = rng() < 0.3 ? 0 : rng() < 0.7 ? 1 : 2 + Math.floor(rng() * 2)
  let text = `${pick(COL_NAMES)} ${casify(pick(TYPES))}`
  if (rng() < 0.5) text += ` ${casify(pick(DEFAULTS))}`
  for (let idx = 0; idx < count; idx += 1) text += ` ${casify(pick(OPTIONS))}`
  return text
}

function makeItem(): string {
  return rng() < 0.75 ? makeColumn() : pick(TABLE_ITEMS)
}

function makeCreate(): string {
  const count = rng() < 0.4 ? 1 : rng() < 0.7 ? 2 : 3
  const items: string[] = []
  for (let idx = 0; idx < count; idx += 1) items.push(makeItem())
  let tail = ''
  const optCount = rng() < 0.5 ? 0 : rng() < 0.7 ? 1 : 2
  const opts: string[] = []
  for (let idx = 0; idx < optCount; idx += 1) opts.push(pick(TABLE_OPTIONS))
  if (opts.length > 0) tail = ` ${opts.join(pick([' ', ', ']))}`
  return `${casify('CREATE')} ${casify('TABLE')} ${pick(TABLE_NAMES)} (${items.join(', ')})${tail}${pick(TAILS)}`
}

// Fixed inputs. Controls must hit the fast path. Boundary inputs and suffix probes must match the
// baseline, or decline when the baseline splits the word.
const REQUIRED_CONTROLS = [
  'CREATE TABLE t (a DATETIME(0))',
  'CREATE TABLE t (a DATETIME(6) NOT NULL)',
  'CREATE TABLE t (a INT DEFAULT -1)',
  'CREATE TABLE t (a DATETIME DEFAULT CURRENT_TIMESTAMP)',
  'CREATE TABLE t (a DECIMAL(5,2) DEFAULT 1.5)',
  'CREATE TABLE t (a INT DEFAULT NULL)',
  'CREATE TABLE t (a VARCHAR(5) CHARACTER SET utf8mb4)',
  'CREATE TABLE t (a VARCHAR(5) COLLATE utf8mb4_bin)',
  "CREATE TABLE t (a INT COMMENT 'x')",
  'CREATE TABLE t (a DATETIME ON UPDATE CURRENT_TIMESTAMP)',
  'CREATE TABLE t (a DATETIME ON UPDATE CURRENT_TIMESTAMP(0))',
  'CREATE TABLE t (a INT, KEY k (a))',
  'CREATE TABLE t (a INT, UNIQUE (a))',
  'CREATE TABLE t (a INT, UNIQUE KEY u (a, b))',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=5',
  'CREATE TABLE t (a INT) ENGINE=InnoDB AUTO_INCREMENT=5',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=5, ENGINE=InnoDB',
]
const CONTROLS = [
  ...REQUIRED_CONTROLS,
  'CREATE TABLE t (a DATETIME DEFAULT -1.5)',
  'CREATE TABLE t (a INT DEFAULT NULL NOT NULL)',
  'CREATE TABLE t (a INT DEFAULT CURRENT_TIMESTAMP(3))',
  'CREATE TABLE t (a VARCHAR(5) CHARACTER SET utf8mb4 COLLATE utf8mb4_bin COMMENT \'x\')',
  'CREATE TABLE t (a DATETIME(6) ON UPDATE CURRENT_TIMESTAMP(6) DEFAULT CURRENT_TIMESTAMP)',
  'CREATE TABLE t (a INT, KEY (a, b))',
  'CREATE TABLE t (a INT) AUTO_INCREMENT 5',
  'CREATE TABLE t (a INT) ENGINE InnoDB',
  'CREATE TABLE t (a INT) AS SELECT 1',
  'CREATE TABLE t (a INT) IGNORE AS SELECT 1',
  'CREATE TABLE t (a DATETIME(7))',
  'CREATE TABLE t (a INT, KEY k (a) USING BTREE)',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=05',
]
const FIXED_BOUNDARY = [
  'CREATE TABLE t (a DATETIME(0)x)',
  'CREATE TABLE t (a DATETIME(-1))',
  'CREATE TABLE t (a DATETIME(1,2))',
  'CREATE TABLE t (a DATETIME())',
  'CREATE TABLE t (a DATETIME(0) UNSIGNED)',
  'CREATE TABLE t (a INT DEFAULT CURRENT_TIMESTAMP(0))',
  'CREATE TABLE t (a INT DEFAULT current_timestamp)',
  'CREATE TABLE t (a INT DEFAULT NULLx)',
  'CREATE TABLE t (a INT DEFAULT +1)',
  'CREATE TABLE t (a INT DEFAULT 1e3)',
  'CREATE TABLE t (a INT DEFAULT (1+1))',
  "CREATE TABLE t (a INT DEFAULT 'a' 'b')",
  'CREATE TABLE t (a VARCHAR(5) CHARACTER SET)',
  'CREATE TABLE t (a VARCHAR(5) CHARACTER utf8mb4)',
  'CREATE TABLE t (a VARCHAR(5) COLLATE)',
  "CREATE TABLE t (a INT COMMENT 'a' 'b')",
  'CREATE TABLE t (a INT COMMENT x)',
  'CREATE TABLE t (a DATETIME ON UPDATE NOW())',
  'CREATE TABLE t (a DATETIME ON UPDATE CURRENT_TIMESTAMPx)',
  'CREATE TABLE t (a DATETIME ON UPDATE CURRENT_TIMESTAMP(7))',
  'CREATE TABLE t (a DATETIME ON UPDATE CURRENT_TIMESTAMP(1.5))',
  'CREATE TABLE t (a INT FIRST)',
  'CREATE TABLE t (a INT AFTER b)',
  'CREATE TABLE t (a INT, KEY k)',
  'CREATE TABLE t (a INT, KEY k ())',
  'CREATE TABLE t (a INT, KEY k (a) USING BTREE)',
  'CREATE TABLE t (a INT, UNIQUE INDEX i (a))',
  'CREATE TABLE t (a INT, UNIQUE u)',
  'CREATE TABLE t (a INT, KEY (a DESC))',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=05',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=0',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=1234567890',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=12345678901',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=-1',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=5 6',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=5 COMMENT x',
  'CREATE TABLE t (a INT) ENGINE=select',
  'CREATE TABLE t (a INT) ENGINE=`InnoDB`',
  'CREATE TABLE t (a INT) ENGINE=',
  'CREATE TABLE t (a INT) ROW_FORMAT=DYNAMIC',
  'CREATE TABLE t (a INT) AUTO_INCREMENT=5,',
  'CREATE TABLE t (a INT) IGNORE (a INT)',
  'CREATE TABLE t (a INT) REPLACE (SELECT 1)',
  'CREATE TABLE t (a INT) (SELECT 1)',
  'CREATE TABLE t (a INT) SELECT 1',
]
// Keyword-plus-letters and keyword-plus-digit suffixes after each keyword. The baseline splits some of
// these and throws on others, and the fast path must match both.
const SUFFIXES = ['d', 'x', '_x', '1', 'binaryd', ' d', 'ds', 'ax']
const SUFFIX_TEMPLATES = [
  'CREATE TABLE t (a DATETIME{s})',
  'CREATE TABLE t (a DATETIME({s}))',
  'CREATE TABLE t (a INT DEFAULT CURRENT_TIMESTAMP{s})',
  'CREATE TABLE t (a INT DEFAULT NULL{s})',
  'CREATE TABLE t (a VARCHAR(5) CHARACTER SET{s} utf8mb4)',
  'CREATE TABLE t (a VARCHAR(5) COLLATE{s} utf8mb4_bin)',
  "CREATE TABLE t (a INT COMMENT{s} 'x')",
  'CREATE TABLE t (a DATETIME ON UPDATE CURRENT_TIMESTAMP{s})',
  'CREATE TABLE t (a INT, KEY{s} k (a))',
  'CREATE TABLE t (a INT, UNIQUE{s} (a))',
  'CREATE TABLE t (a INT) AUTO_INCREMENT{s}=5',
  'CREATE TABLE t (a INT) ENGINE{s}=InnoDB',
]
const SUFFIX_INPUTS = SUFFIX_TEMPLATES.flatMap((tpl) => SUFFIXES.map((s) => tpl.replaceAll('{s}', s)))

const TOTAL_LIMIT = 2600
const inputs = new Map<string, string>() // sql -> context name
for (const sql of CONTROLS) inputs.set(sql, 'control')
for (const sql of FIXED_BOUNDARY) if (!inputs.has(sql)) inputs.set(sql, 'fixed')
for (const sql of SUFFIX_INPUTS) if (!inputs.has(sql)) inputs.set(sql, 'suffix')

// Saved regressions (difftest/regressions/b49-*.json) replay as fixed inputs on every run.
const SAVED = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b49-\d+\.json$/.test(name))
  .map((name) => (JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }).sql)
for (const sql of SAVED) if (!inputs.has(sql)) inputs.set(sql, 'saved')
const fixedCount = inputs.size

const GENERATORS: { name: string, target: number, make: () => string }[] = [
  { name: 'create', target: 2000, make: makeCreate },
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
const formHits = { columns: 0, tableOptions: 0, keys: 0 }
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
    if (/\(.*\b(DATETIME|CHARACTER|COLLATE|COMMENT|ON\s+UPDATE|DEFAULT|UNIQUE|INT|VARCHAR)\b/i.test(sql)) formHits.columns += 1
    if (/\)\s*(AUTO_INCREMENT|ENGINE)\b/i.test(sql)) formHits.tableOptions += 1
    if (/,\s*(KEY|UNIQUE)\b/i.test(sql)) formHits.keys += 1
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
  for (; fs.existsSync(path.join(REGRESSIONS, `b49-${String(number).padStart(3, '0')}.json`)); number += 1) { /* keep existing files */ }
  minimizedSeen.set(minimal, number)
  const file = path.join(REGRESSIONS, `b49-${String(number).padStart(3, '0')}.json`)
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
console.log(`  column forms:      ${formHits.columns}`)
console.log(`  table options:     ${formHits.tableOptions}`)
console.log(`  table keys:        ${formHits.keys}`)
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
if (formHits.columns === 0) console.log('no fast hits with column forms')
if (formHits.tableOptions === 0) console.log('no fast hits with table options')
if (formHits.keys === 0) console.log('no fast hits with table keys')
console.log(`runtime:             ${((Date.now() - startedAt) / 1000).toFixed(1)} s`)

const ok = failures.length === 0 && missingControls.length === 0 && totalHits > 0 &&
  formHits.columns > 0 && formHits.tableOptions > 0 && formHits.keys > 0
process.exit(ok ? 0 : 1)

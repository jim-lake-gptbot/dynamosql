// ALTER TABLE index, key, constraint and MODIFY actions, plus SET with div_precision_increment and
// other DIV/MOD-prefixed variable names after a scope word.
// Run from the package dir: node --import tsx difftest/alter-scanner.mts
//
// Each input runs on the candidate build (build/mysql.mjs) and on the Peggy reference
// (bench/reference/mysql.mjs), through both parse() and astify(), with and without location options.
// - If Peggy throws, the candidate must throw the same error name and message (first 200 chars).
// - If Peggy parses, the candidate result must deep-equal the reference raw.
// - Positive fast hits must record a route event with restart:false and no Peggy call.
// - Fallback controls must reach Peggy.
// Generated combinations cover long action lists, invalid final tokens and operand continuations.
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD } from './build-candidate.mts'
import { BASELINE_BUILD } from './build-candidate.mts'

const RESTART_NEEDLE_CTRL = 'if (body !== RESTART) {'
const RESTART_NEEDLE_DIRECT = 'if (ast !== RESTART) {'
const PEGGY_ASTONLY = '  const result = peggyParse(input, parseOptions);'
const PEGGY_PARSE = 'if (result === UNSUPPORTED) return peggyParse(input, parseOptions);'
const FAST_AST = 'if (fast !== UNSUPPORTED) return fast.ast;'
const FAST_PARSE = 'const result = tryFast(input, parseOptions);'

const bundle = readFileSync(CANDIDATE_BUILD, 'utf8')
// Bundle shape: control tests an intermediate `body`; the direct-AST build (experiment A) binds the
// final SelectAst as `ast` at the same spot. Exactly one shape may match (count pinned below).
const restartDirect = bundle.split(RESTART_NEEDLE_DIRECT).length - 1
assert.equal(restartDirect + (bundle.split(RESTART_NEEDLE_CTRL).length - 1), 1, 'one RESTART test expected')
const RESTART_NEEDLE = restartDirect === 1 ? RESTART_NEEDLE_DIRECT : RESTART_NEEDLE_CTRL
const RESTART_VAR = restartDirect === 1 ? 'ast' : 'body'
assert.equal(bundle.split(PEGGY_ASTONLY).length - 1, 1, 'one astOnly Peggy fallback expected')
assert.equal(bundle.split(PEGGY_PARSE).length - 1, 1, 'one parse Peggy fallback expected')
assert.equal(bundle.split(FAST_AST).length - 1, 1, 'one astOnly fast return expected')
assert.equal(bundle.split(FAST_PARSE).length - 1, 1, 'one parse fast call expected')

const dir = mkdtempSync(path.join(os.tmpdir(), 'alter-scanner-'))
const file = path.join(dir, 'alter-scanner-counted.mjs')
writeFileSync(file, bundle
  .replace(RESTART_NEEDLE, `globalThis.__as?.('restart', ${RESTART_VAR} === RESTART); ${RESTART_NEEDLE}`)
  .replace(PEGGY_ASTONLY, `globalThis.__as?.('peggy-astify'); ${PEGGY_ASTONLY}`)
  .replace(PEGGY_PARSE, `globalThis.__as?.('peggy-parse'); ${PEGGY_PARSE}`)
  .replace(FAST_AST, `globalThis.__as?.('fast-astify'); ${FAST_AST}`)
  .replace(FAST_PARSE, `${FAST_PARSE} if (result !== UNSUPPORTED) globalThis.__as?.('fast-parse');`))

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}
type ParserCtor = new () => ParserLike
const Counted = ((await import(pathToFileURL(file).href)) as { Parser: ParserCtor }).Parser
const Candidate = ((await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: ParserCtor }).Parser
const Reference = ((await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: ParserCtor }).Parser
rmSync(dir, { recursive: true, force: true })

let events: string[] = []
;(globalThis as unknown as { __as?: (kind: string, restarted?: boolean) => void }).__as = (kind, restarted) => {
  events.push(restarted === undefined ? kind : `${kind}:${restarted}`)
}

const OPTIONS: Array<{ label: string, opt: unknown }> = [
  { label: 'default', opt: { database: 'MySQL' } },
  { label: 'locations', opt: { database: 'MySQL', includeLocations: true } },
]

function outcome(fn: () => unknown): { ok: true, value: unknown } | { ok: false, name: string, message: string } {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as Error
    return { ok: false, name: e.name, message: String(e.message).slice(0, 200) }
  }
}

let checks = 0
function compare(sql: string): void {
  const reference = new Reference()
  const candidate = new Candidate()
  for (const { label, opt } of OPTIONS) {
    for (const api of ['parse', 'astify'] as const) {
      const expected = outcome(() => reference[api](sql, opt))
      const actual = outcome(() => candidate[api](sql, opt))
      const where = `${api} ${label}: ${sql}`
      if (!expected.ok) {
        assert.equal(actual.ok, false, `candidate must reject, Peggy throws: ${where}`)
        if (!actual.ok) {
          assert.equal(actual.name, expected.name, `error name differs: ${where}`)
          assert.equal(actual.message, expected.message, `error message differs: ${where}`)
        }
      } else {
        assert.equal(actual.ok, true, `candidate threw, Peggy parses: ${where}: ${actual.ok ? '' : actual.message}`)
        if (actual.ok) {
          assert.deepEqual(actual.value, expected.value, `result differs from Peggy: ${where}`)
        }
      }
      checks += 1
    }
  }
}

function routeEvents(sql: string): string[] {
  events = []
  outcome(() => new Counted().astify(sql, { database: 'MySQL' }))
  return [...events]
}

// Positive fast hits. These must take the AST-only route with no restart and no Peggy call.
// Every statement here is accepted by MySQL 8.4 (checked with PREPARE in a scratch database).
const FAST_SQL = [
  'ALTER TABLE ix ADD INDEX ia (a)',
  'ALTER TABLE ix ADD KEY (b)',
  'ALTER TABLE ix ADD INDEX (a)',
  'ALTER TABLE ix ADD INDEX ibc (b, c) USING BTREE',
  'ALTER TABLE ix ADD INDEX ih (c) USING HASH',
  'ALTER TABLE ix ADD UNIQUE uc (c)',
  'ALTER TABLE ix ADD UNIQUE (b)',
  'ALTER TABLE ix ADD UNIQUE INDEX u (a)',
  'ALTER TABLE ix ADD CONSTRAINT cn_a UNIQUE (a, b)',
  'ALTER TABLE ix ADD PRIMARY KEY (id)',
  'ALTER TABLE ix DROP INDEX ia',
  'ALTER TABLE ix DROP KEY ibc',
  'ALTER TABLE ix DROP PRIMARY KEY',
  'ALTER TABLE ix ADD INDEX ia (a), DROP INDEX ib, ADD COLUMN d INT AFTER id',
  'ALTER TABLE mw MODIFY COLUMN v INT',
  'ALTER TABLE mw MODIFY v INT',
  'ALTER TABLE mw MODIFY COLUMN s VARCHAR(50) NOT NULL',
  'ALTER TABLE mpos MODIFY COLUMN b VARCHAR(4) FIRST',
  'ALTER TABLE mpos MODIFY COLUMN a INT AFTER b',
  'ALTER TABLE mdef MODIFY COLUMN v INT NOT NULL DEFAULT 5',
  'ALTER TABLE mc MODIFY COLUMN n VARCHAR(10), MODIFY COLUMN s INT',
  'ALTER TABLE mai MODIFY COLUMN id INT NOT NULL AUTO_INCREMENT',
  'ALTER TABLE db1.mw MODIFY COLUMN v INT',
  'ALTER TABLE mu RENAME TO mu_final, MODIFY COLUMN bb VARCHAR(20) FIRST',
  'SET SESSION div_precision_increment = 10',
  'SET SESSION div_precision_increment = 4',
  'SET GLOBAL div_precision_increment = 3',
  // Batch D made ON, OFF and DEFAULT native SET values for system variables. Before that they
  // were fallback controls below.
  'SET SESSION div_precision_increment = ON',
  'SET SESSION div_precision_increment = DEFAULT',
  // A scalar-subquery SET value is now read natively (2026-12-30 adjudication): exact parse/astify
  // parity to the reference (agent2b probes); MySQL accepts SET ... = (SELECT 1).
  'SET SESSION div_precision_increment = (SELECT 1)',
]
for (const sql of FAST_SQL) {
  const seen = routeEvents(sql)
  assert.ok(seen.length > 0, `empty route trace: ${sql}`)
  assert.ok(seen.some((e) => e.startsWith('fast-')), `missing fast-route event: ${sql} saw ${seen.join(',')}`)
  const failures = seen.filter((e) => e === 'restart:true' || e.startsWith('peggy'))
  assert.deepEqual(failures, [], `fast hit must not restart or call Peggy: ${sql} saw ${seen.join(',')}`)
  compare(sql)
}

// Fallback controls. These must reach Peggy, and their results must still match.
const FALLBACK_SQL = [
  // Operand continuations: the DIV and MOD split stays, so these decline as before.
  'SELECT 1 DIVb',
  'SELECT a MOD_x FROM t',
  'SELECT a mod1 FROM t',
  'SELECT NULL mody',
  // Index forms the fast path does not read.
  'ALTER TABLE ix ADD INDEX ia (a) USING FOO',
  'ALTER TABLE ix ADD FULLTEXT INDEX ft (a)',
  'ALTER TABLE ix ADD FOREIGN KEY (a) REFERENCES p (b)',
  'ALTER TABLE ix ADD CONSTRAINT ck CHECK (a > 0)',
  'ALTER TABLE ix ADD CONSTRAINT cf FOREIGN KEY (a) REFERENCES p (b)',
  'ALTER TABLE ix DROP FOREIGN KEY fk',
  'ALTER TABLE ix DROP CONSTRAINT cn',
  // MODIFY on a qualified column: the fast path declines qualified names.
  'ALTER TABLE ix MODIFY COLUMN ix.a INT',
  // SET forms the variable reader declines: ON in an expression.
  'SET SESSION div_precision_increment = ON + 0',
]
for (const sql of FALLBACK_SQL) {
  const seen = routeEvents(sql)
  assert.ok(seen.some((e) => e.startsWith('peggy')), `fallback control must reach Peggy: ${sql} saw ${seen.join(',') || '(none)'}`)
  compare(sql)
}

// Malformed neighbours of the fast forms. Each one must match Peggy's error, or its accepted result.
const MALFORMED_SQL = [
  'ALTER TABLE mw MODIFY',
  'ALTER TABLE mw MODIFY COLUMN',
  'ALTER TABLE mw MODIFY COLUMN v INT,',
  'ALTER TABLE mw MODIFY COLUMN v INT FIRST AFTER s',
  'ALTER TABLE mw MODIFY COLUMN v INT AFTER',
  'ALTER TABLE ix ADD UNIQUE INDEX (a) garbage',
  'ALTER TABLE ix ADD UNIQUE KEY',
  'ALTER TABLE ix ADD INDEX',
  'ALTER TABLE ix ADD INDEX ia',
  'ALTER TABLE ix ADD INDEX ia (a',
  'ALTER TABLE ix ADD INDEX ia (a) USING',
  'ALTER TABLE ix ADD CONSTRAINT UNIQUE',
  'ALTER TABLE ix ADD CONSTRAINT cn_a',
  'ALTER TABLE ix ADD PRIMARY KEY',
  'ALTER TABLE ix ADD PRIMARY KEY (a) garbage',
  'ALTER TABLE ix DROP PRIMARY',
  'ALTER TABLE ix DROP INDEX',
  'ALTER TABLE ix DROP KEY ia, ',
  'ALTER TABLE ix DROP INDEX ia garbage',
  'ALTER TABLE ix ADD INDEX ia (a), ',
  'ALTER TABLE ix ADD INDEX ia (a) ;',
  'SET SESSION div_precision_increment',
  'SET SESSION div_precision_increment =',
  'SET SESSION div_precision_increment = 3,',
  'SET SESSION div_precision_increment = 3 garbage',
  'SET SESSION div_precision_increment = 3 ; SELECT 1',
]
for (const sql of MALFORMED_SQL) {
  compare(sql)
}

// Generated combinations. The generator is deterministic, so a failure reproduces by index.
const ACTIONS = [
  (n: number) => `ADD INDEX i${n} (a${n})`,
  (n: number) => `ADD KEY (k${n})`,
  (n: number) => `ADD UNIQUE u${n} (c${n}) `,
  (n: number) => `ADD CONSTRAINT cn${n} UNIQUE (d${n}, e${n})`,
  (n: number) => `DROP INDEX i${n}`,
  (n: number) => `DROP KEY k${n}`,
  (n: number) => `MODIFY COLUMN m${n} INT NOT NULL DEFAULT ${n}`,
  (n: number) => `MODIFY m${n} VARCHAR(${(n % 9) + 1}) AFTER a${n}`,
  (n: number) => `MODIFY COLUMN m${n} TINYINT FIRST`,
  (n: number) => `ADD COLUMN x${n} INT`,
]
const TAILS = ['', ' garbage', ')', ', ', ' DIVb', ' MOD_x', ' ON', ';']
function actionList(count: number, base: number): string {
  const parts: string[] = []
  for (let i = 0; i < count; i++) {
    const n = base + i
    parts.push(ACTIONS[(n * 7 + i) % ACTIONS.length](n))
  }
  return parts.join(', ')
}
let generated = 0
for (let count = 1; count <= 6; count++) {
  for (let base = 1; base <= 3; base++) {
    for (const tail of TAILS) {
      compare(`ALTER TABLE gen_t ${actionList(count, base)}${tail}`)
      generated += 1
    }
  }
}
for (let count = 8; count <= 16; count += 4) {
  compare(`ALTER TABLE gen_t ${actionList(count, 1)}`)
  generated += 1
}
// Operand continuations and SET forms with each scope and a range of suffixes.
for (const scope of ['', 'GLOBAL ', 'SESSION ', 'LOCAL ', 'PERSIST ']) {
  for (const name of ['div_precision_increment', 'div_x', 'mod_a', 'DIV_Q', 'mod1', 'div_precision_increment_2']) {
    for (const value of ['3', '10', "'x'", 'a']) {
      compare(`SET ${scope}${name} = ${value}`)
      generated += 1
    }
  }
}
for (const left of ['1', 'a', 'NULL', "'s'"]) {
  for (const op of ['DIVb', 'MOD_x', 'mod1', 'mody', 'DIV', 'MOD']) {
    compare(`SELECT ${left} ${op}`)
    generated += 1
  }
}

// Decline-path inputs. Each one is either a backtick-quoted ALTER TABLE name (tokens.ts isNameToken, qident
// case) or an ADD UNIQUE / ADD CONSTRAINT form with a non-identifier name or column (alter.ts and
// create-table.ts optionalIndexName). Each must equal Peggy's outcome.
const DECLINE_SQL = [
  'ALTER TABLE `mw` MODIFY COLUMN v INT',
  'ALTER TABLE `s`.`mw` MODIFY COLUMN v INT',
  'ALTER TABLE mw ADD UNIQUE KEY uq (1)',
  'ALTER TABLE mw ADD UNIQUE KEY 1 (a)',
  'ALTER TABLE mw ADD CONSTRAINT 1 UNIQUE (a)',
  'ALTER TABLE mw ADD CONSTRAINT SELECT UNIQUE (a)',
]
for (const sql of DECLINE_SQL) compare(sql)

console.log(`alter-scanner: ${checks} comparisons, ${FAST_SQL.length} fast hits, ${FALLBACK_SQL.length} fallback controls, ${MALFORMED_SQL.length} malformed, ${generated} generated`)

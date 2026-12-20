// Run after npm run build. Compare the two public APIs against the Peggy reference parser.
// The Cartesian products deliberately include nearby matching controls.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { pathToFileURL } from 'node:url'
import { diffValues, encodeValue } from '../bench/oracle.mjs'
import { candidatePath, referencePath } from '../bench/select.mjs'

const reference = pathToFileURL(referencePath())
const candidate = pathToFileURL(candidatePath())
const identity = JSON.parse(readFileSync(new URL('../bench/reference/identity.json', import.meta.url), 'utf8'))
function hash(url) {
  return createHash('sha256').update(readFileSync(url)).digest('hex')
}
if (hash(reference) !== identity.bundle.sha256) throw new Error('Unexpected Peggy reference bundle')
const candidateHash = hash(candidate)
if (candidateHash === identity.bundle.sha256) throw new Error('Rebuild the candidate before replay')
const { Parser: Peggy } = await import(reference.href)
const { Parser: Candidate } = await import(candidate.href)

const patterns = new Set()
function addPatterns(operands, operators, tails) {
  for (const operand of operands) {
    for (const operator of operators) {
      for (const tail of tails) patterns.add(`SELECT a ${operator} ${operand}${tail}`)
    }
  }
}
addPatterns(
  ['1', '1.5', '1e2', '1.0', '0xAB', "X'12'", "b'01'", '0b01', '0b1', '0b0', 'TRUE', 'FALSE',
    'NULL', "'abc'", '"abc"', "DATE '2020-03-01'", 'CURRENT_DATE', 'CURRENT_TIMESTAMP', 'a', 'ABS(a)', '-2', '+2'],
  ['LIKE', 'NOT LIKE', 'SOUNDS LIKE'],
  ['', ' AND b', ' + b', ' + 1', ' * x', ' DIV 2', ' | b', ' & b', ' << b', ' ^ 2', ' % 2',
    ' COLLATE utf8_bin', ' IS NULL', ' = 1', ' IN (1,2)', ' LIKE c', ' BETWEEN 1 AND 2', ' OR b', ' FROM t', ' AS z FROM t'],
)
addPatterns(
  ['1', '3', '0b101', 'true', 'false', 'null', 'CURRENT_DATE', 'CURRENT_TIMESTAMP', '-1', '1.2', '2e2', '+1', "'s'", 'a', '(a)'],
  ['LIKE', 'NOT LIKE'],
  ['+a', ' + 1', '-1', ' * 1', ' / 1', ' + ABS(a)', ' + a.b', ' DIV 1', ' AND a', ' OR a', ' = b', ' IS NULL'],
)
patterns.add('SELECT a LIKE 0b1010')

const defaults = new Set()
for (const escape of ['n', 't', 'b', 'r', 'f', '0', 'Z', '%', '\\']) {
  const value = `'a\\${escape}b'`
  defaults.add(`CREATE TABLE t (a TEXT DEFAULT ${value})`)
  defaults.add(`CREATE TABLE t (a TEXT DEFAULT ${value} NOT NULL)`)
  defaults.add(`ALTER TABLE t ADD a TEXT DEFAULT ${value}`)
  defaults.add(`CREATE TABLE t (a TEXT DEFAULT (${value}))`)
}
for (const type of ['INT', 'VARCHAR(8)', 'DATETIME', 'TIMESTAMP', 'FLOAT', 'BIGINT', 'TEXT']) {
  defaults.add(`CREATE TABLE t (b ${type} DEFAULT 'x\\ty')`)
}

const windows = new Set(['SELECT RANK() OVER (PARTITION BY "s" ORDER BY a)'])
for (const key of ['"abc"', "'abc'", 'a']) {
  for (const clause of [`PARTITION BY ${key}`, `PARTITION BY a, ${key}`, `PARTITION BY ${key} ORDER BY b`, `ORDER BY ${key}`]) {
    windows.add(`SELECT SUM(x) OVER (${clause}) FROM t`)
  }
}

function outcome(Parser, sql, method) {
  const parser = new Parser()
  try {
    return { ok: true, result: parser[method](sql, { database: 'MySQL' }) }
  } catch (error) {
    const { name, message, location, expected, found } = error
    return { ok: false, name, message, location, expected, found }
  }
}

console.log('Candidate SHA-256', candidateHash)
for (const [group, inputs] of Object.entries({ patterns, defaults, windows })) {
  const stats = { group, cases: inputs.size, different: 0, parse: 0, astify: 0, unexpectedAcceptances: 0 }
  for (const sql of inputs) {
    const failures = {}
    for (const method of ['parse', 'astify']) {
      const base = outcome(Peggy, sql, method)
      const actual = outcome(Candidate, sql, method)
      if (JSON.stringify(encodeValue(base)) === JSON.stringify(encodeValue(actual))) continue
      stats[method]++
      if (!base.ok && actual.ok) failures[method] = 'unexpected acceptance'
      else failures[method] = diffValues(base, actual)[0] ?? 'encoded values differ'
    }
    if (!Object.keys(failures).length) continue
    stats.different++
    if (failures.parse === 'unexpected acceptance') stats.unexpectedAcceptances++
    if (stats.different <= 3 || process.argv.includes('--all')) console.log(JSON.stringify({ sql, ...failures }))
  }
  console.log(JSON.stringify(stats))
  if (stats.different > 0) process.exitCode = 1
}

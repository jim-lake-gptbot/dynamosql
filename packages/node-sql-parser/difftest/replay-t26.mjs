// Standalone diagnostic for the T26 review. A difference alone does not establish
// which parser is correct. See BENCH_TODO.md for the MySQL 8.4 checks.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { diffValues, encodeValue } from '../bench/oracle.mjs'

const reference = new URL('../bench/baseline/mysql.mjs', import.meta.url)
const candidate = new URL('../build/mysql.mjs', import.meta.url)
const identity = JSON.parse(readFileSync(new URL('../bench/baseline/identity.json', import.meta.url), 'utf8'))
function hash(url) {
  return createHash('sha256').update(readFileSync(url)).digest('hex')
}
if (hash(reference) !== identity.baseline.sha256) throw new Error('Unexpected frozen Peggy baseline')
const candidateHash = hash(candidate)
if (candidateHash === identity.baseline.sha256) throw new Error('Rebuild the candidate before replay')
const { Parser: Peggy } = await import(reference.href)
const { Parser: Candidate } = await import(candidate.href)

const patterns = []
for (const op of ['LIKE', 'NOT LIKE']) {
  for (const rhs of ['-0b11', '+0x01', '-0x01']) {
    for (const tail of ['', '+1', ' + 1', ' + x', ' AND b', ' || 1', ' AS x', ' DIV 2', ' * 2', ' | 3']) {
      patterns.push(`SELECT a ${op} ${rhs}${tail}`)
    }
  }
}

const changes = []
for (const name of ['column1', 'column2', 'column123', 'column01', 'column0', 'column10', 'COLUMN1', 'column9x', 'ColumN7']) {
  for (const type of ['INT', 'INT DEFAULT 5', 'VARCHAR(10) NOT NULL', 'INT AFTER c', 'INT FIRST']) {
    changes.push(`ALTER TABLE t CHANGE ${name} y ${type}`)
  }
}

const aliases = []
for (const from of ['u `null`', 'u AS `null`', 'u `null` JOIN v ON v.id=`null`.id']) {
  for (const value of ['a', '`null`.a', 'VALUES(a)']) {
    aliases.push(`INSERT INTO t (a) SELECT \`null\`.a FROM ${from} ON DUPLICATE KEY UPDATE a = ${value}`)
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
console.log('Diagnostic only. Check differences and agreements against MySQL 8.4.')
for (const [group, inputs] of Object.entries({ patterns, changes, aliases })) {
  const stats = { group, cases: inputs.length, different: 0, parse: 0, astify: 0 }
  for (const sql of inputs) {
    const differences = {}
    for (const method of ['parse', 'astify']) {
      const base = outcome(Peggy, sql, method)
      const actual = outcome(Candidate, sql, method)
      if (JSON.stringify(encodeValue(base)) === JSON.stringify(encodeValue(actual))) continue
      stats[method]++
      differences[method] = diffValues(base, actual)[0] ?? 'encoded values differ'
    }
    const changed = Object.keys(differences).length > 0
    if (changed) stats.different++
    if (process.argv.includes('--all') || (changed && stats.different <= 3)) {
      console.log(JSON.stringify({ group, sql, differences }))
    }
  }
  console.log(JSON.stringify(stats))
}

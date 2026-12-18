// From packages/node-sql-parser, run npm run build then node difftest/replay-t15.mjs.
// Reproduce interactions missed by the per-production suites. Exit 1 on any difference.
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { diffValues, encodeValue } from '../bench/oracle.mjs'
import { projectReference } from './nested-projection.mts'

function hash(url) {
  return createHash('sha256').update(readFileSync(url)).digest('hex')
}

const reference = new URL('../bench/baseline/mysql.mjs', import.meta.url)
const candidate = new URL('../build/mysql.mjs', import.meta.url)
const identity = JSON.parse(readFileSync(new URL('../bench/baseline/identity.json', import.meta.url), 'utf8'))
if (hash(reference) !== identity.baseline.sha256) throw new Error('Unexpected frozen Peggy baseline SHA-256')
const candidateHash = hash(candidate)
if (candidateHash === identity.baseline.sha256) throw new Error('Candidate is the frozen reference. Rebuild before replay.')
const { Parser: Peggy } = await import(reference.href)
const { Parser: Candidate } = await import(candidate.href)

const cases = [
  "SELECT rank() over (partition by 'ab' order by b)",
  "SELECT CONVERT(-a,CHAR)",
  "SELECT x FROM u WHERE x IN (SELECT (a) FROM t)",
  "SELECT x, (SELECT (a) FROM u) FROM t",
  "SELECT ROW_NUMBER((a,b)) OVER () FROM t",
  "SELECT NTILE((a,b)) OVER () FROM t",
  "SELECT RANK((a,b)) OVER () FROM t",
  "SELECT LEAD((a,b)) OVER () FROM t",
  "SELECT FIRST_VALUE((a,b)) OVER () FROM t",
  "SELECT ABS((a,b)) FROM t",
  "SELECT ABS((a,b)) OVER () FROM t",
  "SELECT IF((a,b)) FROM t",
  "SELECT IF((a,b)) OVER () FROM t",
  "SELECT DEFAULT((a,b)) FROM t",
  "SELECT DEFAULT((a,b)) OVER () FROM t",
  "SELECT CHAR((a,b)) FROM t",
  "SELECT CHAR((a,b)) OVER () FROM t",
  "SELECT LAG((a,b)) OVER () FROM t",
  "SELECT DATE((a,b)) FROM t",
  "SELECT DATE((a,b)) OVER () FROM t",
  "SELECT INSERT((a,b)) FROM t",
  "SELECT INTERVAL((a,b)) FROM t",
  "SELECT CONCAT((a,b)) FROM t",
  "SELECT CONCAT((a,b)) OVER () FROM t",
  "SELECT CONVERT((a,b),CHAR)",
  "SELECT x FROM u WHERE x IN (SELECT (a,b) FROM t)",
  "SELECT x, (SELECT (a,b) FROM u) FROM t",
  "SELECT CONVERT((SELECT x FROM t),CHAR)",
  "SELECT CONVERT(CASE WHEN a THEN b END,CHAR)",
  "SELECT CONVERT(a->>'$.k',CHAR)",
  "SELECT CONVERT(SUM(a) OVER (),CHAR)",
  "SELECT CONVERT(count(*),CHAR)",
  "SELECT sum(x) over (order by y ROWS 10000000000000000 preceding) FROM t",
  "SELECT sum(x) over (order by y RANGE 10000000000000000 preceding) FROM t",
  "SELECT sum(x) over (order by y ROWS 9007199254740992 preceding) FROM t",
  "SELECT sum(x) over (order by y RANGE 9007199254740992 preceding) FROM t",
  "SELECT sum(x) over (order by y ROWS 9999999999999999999999999 preceding) FROM t",
  "SELECT sum(x) over (order by y RANGE 9999999999999999999999999 preceding) FROM t",
  "SELECT CONVERT(SUM(price), CHAR) FROM sales",
  "SELECT CONVERT(ABS(a) + 1, SIGNED) FROM t",
  "SELECT (SELECT (a) FROM t)"
]

function outcome(Parser, method, sql) {
  const parser = new Parser()
  try {
    return { ok: true, result: parser[method](sql, { database: 'MySQL' }) }
  } catch (error) {
    const { name, message, location, expected, found } = error
    return { ok: false, name, message, location, expected, found }
  }
}

function mismatch(expected, actual) {
  if (expected.ok !== actual.ok) return expected.ok ? 'unexpected rejection' : 'unexpected acceptance'
  if (JSON.stringify(encodeValue(expected)) === JSON.stringify(encodeValue(actual))) return null
  return diffValues(expected, actual)[0] ?? 'encoded values differ'
}

const totals = { cases: cases.length, different: 0, parse: 0, astify: 0, unexpectedAcceptances: 0 }
console.log('Candidate SHA-256', candidateHash)
for (const sql of cases) {
  const failures = {}
  for (const method of ['parse', 'astify']) {
    const expected = outcome(Peggy, method, sql)
    if (expected.ok) expected.result = projectReference(method, expected.result)
    const actual = outcome(Candidate, method, sql)
    const diff = mismatch(expected, actual)
    if (diff !== null) {
      failures[method] = diff
      totals[method]++
    }
  }
  if (Object.keys(failures).length > 0) {
    totals.different++
    if (failures.parse === 'unexpected acceptance') totals.unexpectedAcceptances++
    console.log(JSON.stringify({ sql, ...failures }))
  }
}
console.log(JSON.stringify(totals))
if (totals.different > 0) process.exitCode = 1

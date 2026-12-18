// Regression checks for removing tableList/columnList from nested query wrappers.
// The candidate (build/mysql.mjs) must omit the keys on nested wrappers and keep the outer lists.
// The Peggy reference (bench/baseline/mysql.mjs) is wrapped with referenceParser, which projects
// its nested wrappers. The candidate is never projected.
// The error checks compare against the start build (bench-results/LAST_RUN_DIR.txt/start.mjs).
// Usage (from the package dir): node --import tsx difftest/nested-lists.mts
// Exit 1 on any failure.

import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { Parser as Candidate } from '../build/mysql.mjs'
import { Parser as Peggy } from '../bench/baseline/mysql.mjs'
import { Parser as Start } from '../bench-results/compare.F2j3xA/start.mjs'
import { referenceParser } from './nested-projection.mts'

const candidate = new Candidate()
const reference = referenceParser(new Peggy())
const start = new Start()

const OPT = { database: 'MySQL' }
const NO_TRIM = { database: 'MySQL', trimQuery: false }
const LOCATIONS = { database: 'MySQL', parseOptions: { includeLocations: true } }

const SUPPORTED = [
  'SELECT a FROM t',
  'SELECT a FROM t WHERE b IN (SELECT c FROM u)',
  'SELECT (SELECT 1) AS x FROM t',
  'SELECT (SELECT c FROM u WHERE d = 1) AS x FROM t',
  'SELECT a FROM (SELECT b FROM u) x',
  'SELECT a FROM t WHERE EXISTS (SELECT 1 FROM u WHERE u.k = t.k)',
  'SELECT a FROM t UNION SELECT b FROM u',
  'SELECT a FROM t WHERE b = (SELECT MAX(c) FROM u)',
  'SELECT a FROM t JOIN (SELECT k FROM u) y ON y.k = t.k',
]

// Every object that carries an `ast` key is a nested query wrapper.
function nestedWrappers(value: unknown, out: object[] = [], seen = new Set<unknown>()): object[] {
  if (value === null || typeof value !== 'object' || seen.has(value)) return out
  seen.add(value)
  if (!Array.isArray(value) && 'ast' in value) out.push(value)
  for (const v of Object.values(value)) nestedWrappers(v, out, seen)
  return out
}

function astOf(parsed: unknown): unknown {
  return (parsed as { ast: unknown }).ast
}

function errorShape(fn: () => unknown): unknown {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const { name, message, location, found, expected } = err as Record<string, unknown>
    return { ok: false, name, message, location, found, expected }
  }
}

let checks = 0
function check(label: string, fn: () => void): void {
  try {
    fn()
    checks++
  } catch (err) {
    console.error(`FAIL ${label}: ${(err as Error).message.split('\n')[0]}`)
    process.exitCode = 1
  }
}

// 1. No nested list keys on astify or parse().ast, including keys whose list is empty.
for (const sql of SUPPORTED) {
  check(`no nested list keys (astify) ${sql}`, () => {
    const wrappers = nestedWrappers(candidate.astify(sql, OPT))
    for (const w of wrappers) {
      assert.equal('tableList' in w, false)
      assert.equal('columnList' in w, false)
    }
  })
  check(`no nested list keys (parse().ast) ${sql}`, () => {
    const wrappers = nestedWrappers(astOf(candidate.parse(sql, OPT)))
    for (const w of wrappers) {
      assert.equal('tableList' in w, false)
      assert.equal('columnList' in w, false)
    }
  })
}
check('nested wrappers exist for a subquery shape', () => {
  assert.ok(nestedWrappers(candidate.astify(SUPPORTED[1], OPT)).length >= 1)
})

// 2. Outer lists are present and equal the reference.
for (const sql of SUPPORTED) {
  check(`outer lists unchanged ${sql}`, () => {
    const got = candidate.parse(sql, OPT) as { tableList: unknown, columnList: unknown }
    const want = reference.parse(sql, OPT) as { tableList: unknown, columnList: unknown }
    assert.deepStrictEqual(got.tableList, want.tableList)
    assert.deepStrictEqual(got.columnList, want.columnList)
  })
}

// 3. tableList, columnList and whiteListCheck see tables and columns inside a nested reference.
const INNER = 'SELECT a FROM t WHERE b IN (SELECT c FROM secret)'
check('tableList includes inner reference', () => {
  assert.deepStrictEqual(candidate.tableList(INNER, OPT), reference.tableList(INNER, OPT))
  assert.ok(candidate.tableList(INNER, OPT).includes('select::null::secret'))
})
check('columnList includes inner reference', () => {
  assert.deepStrictEqual(candidate.columnList(INNER, OPT), reference.columnList(INNER, OPT))
})
check('whiteListCheck denies inner reference', () => {
  const allowed = ['select::null::t']
  assert.throws(() => candidate.whiteListCheck(INNER, allowed, OPT), /secret/)
  assert.throws(() => reference.whiteListCheck(INNER, allowed, OPT), /secret/)
})

// 4. Results are fresh: mutating one result does not change the next parse.
check('fresh results after mutation', () => {
  const sql = SUPPORTED[1]
  const first = candidate.parse(sql, OPT) as { tableList: string[], ast: unknown }
  first.tableList.push('mutated')
  ;(first.ast as { columns: unknown }).columns = null
  const second = candidate.parse(sql, OPT) as { tableList: string[] }
  assert.deepStrictEqual(second.tableList, reference.parse(sql, OPT).tableList)
  assert.equal(second.tableList.includes('mutated'), false)
})

// 5. Errors then success on the same instance.
check('errors then success', () => {
  assert.throws(() => candidate.parse('SELECT a FROM', OPT))
  const sql = SUPPORTED[1]
  assert.deepStrictEqual(candidate.parse(sql, OPT), reference.parse(sql, OPT))
})

// 6. trimQuery:false keeps the trailing whitespace path equal to the reference.
check('trimQuery:false equals reference', () => {
  const sql = `${SUPPORTED[1]}   `
  assert.deepStrictEqual(candidate.parse(sql, NO_TRIM), reference.parse(sql, NO_TRIM))
  assert.deepStrictEqual(candidate.astify(sql, NO_TRIM), reference.astify(sql, NO_TRIM))
})

// 7. Multi-statement input keeps one entry per statement.
check('multi-statement equals reference', () => {
  const sql = 'SELECT a FROM t WHERE b IN (SELECT c FROM u); SELECT x FROM v'
  assert.deepStrictEqual(candidate.parse(sql, OPT), reference.parse(sql, OPT))
  assert.equal(nestedWrappers(astOf(candidate.parse(sql, OPT))).length >= 1, true)
})

// 8. sqlify round trip on supported shapes: the text matches the reference and reparses to itself.
for (const sql of SUPPORTED) {
  check(`sqlify round trip ${sql}`, () => {
    const text = candidate.sqlify(astOf(candidate.parse(sql, OPT)) as never, OPT)
    assert.equal(text, reference.sqlify(astOf(reference.parse(sql, OPT)) as never, OPT))
    assert.equal(candidate.sqlify(astOf(candidate.parse(text, OPT)) as never, OPT), text)
  })
}

// 9. Forced fast path against Peggy, including includeLocations:true (which routes to Peggy).
for (const sql of SUPPORTED) {
  check(`fast equals Peggy ${sql}`, () => {
    assert.deepStrictEqual(candidate.parse(sql, OPT), reference.parse(sql, OPT))
    assert.deepStrictEqual(candidate.astify(sql, OPT), reference.astify(sql, OPT))
  })
  check(`includeLocations equals Peggy ${sql}`, () => {
    assert.deepStrictEqual(candidate.parse(sql, LOCATIONS), reference.parse(sql, LOCATIONS))
    assert.deepStrictEqual(candidate.astify(sql, LOCATIONS), reference.astify(sql, LOCATIONS))
  })
}

// 10. Bad closing paren and trailing tokens: identical error to the start build.
const BAD = [
  'SELECT a FROM t WHERE b IN (SELECT c FROM u))',
  'SELECT a FROM t WHERE b IN (SELECT c FROM u) extra tokens',
]
for (const sql of BAD) {
  check(`error identical to start build ${sql}`, () => {
    const got = errorShape(() => candidate.parse(sql, OPT))
    const want = errorShape(() => start.parse(sql, OPT))
    assert.equal((got as { ok: boolean }).ok, false)
    assert.deepStrictEqual(got, want)
  })
}

// The start build path is recorded so the report can name it.
const startPath = readFileSync(new URL('../bench-results/LAST_RUN_DIR.txt', import.meta.url), 'utf8').trim()
console.log(`start build: ${startPath}`)
console.log(`nested-lists checks passed: ${checks}`)
if (process.exitCode) console.log('nested-lists: FAILED')

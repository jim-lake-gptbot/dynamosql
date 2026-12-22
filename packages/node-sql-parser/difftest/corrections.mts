// Regression checks for the MySQL parser corrections. Every expected value below is written by hand
// from the MySQL 8.4 behavior recorded in the task notes, not copied from parser output.
// Usage (from the package dir): node --import tsx difftest/corrections.mts [path/to/build.mjs]
// The build path comes from argv[2], then NODE_SQL_PARSER_BUILD, then build/mysql.mjs.
// Exit 1 on any failure.

import assert from 'node:assert/strict'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD } from './build-candidate.mts'

const buildPath = process.argv[2] ?? process.env.NODE_SQL_PARSER_BUILD ?? CANDIDATE_BUILD
const { Parser } = await import(pathToFileURL(path.resolve(buildPath)).href)
const parser = new Parser()
const OPT = { database: 'MySQL' }

const field = (obj: unknown, key: string): unknown => (obj as Record<string, unknown>)[key]
const first = (list: unknown): unknown => (list as unknown[])[0]
const astOf = (sql: string): unknown => parser.parse(sql, OPT).ast
const exprOfFirstColumn = (sql: string): unknown => field(first(field(astOf(sql), 'columns')), 'expr')

let checks = 0
let failures = 0
function check(sql: string, label: string, fn: () => void): void {
  try {
    fn()
    checks += 1
  } catch (err) {
    failures += 1
    console.error(`FAIL ${label}\n  sql: ${JSON.stringify(sql)}\n  ${(err as Error).message.split('\n')[0]}`)
  }
}

// (a) Operator precedence: && binds tighter than || in MySQL, so SELECT 0 && 0 || 1 is (0 && 0) || 1.
{
  const sql = 'SELECT 0 && 0 || 1'
  check(sql, 'outermost operator is ||', () => {
    const expr = exprOfFirstColumn(sql)
    assert.equal(field(expr, 'type'), 'binary_expr')
    assert.equal(field(expr, 'operator'), '||')
  })
  check(sql, 'left operand of || is && over 0 and 0', () => {
    const left = field(exprOfFirstColumn(sql), 'left')
    assert.equal(field(left, 'type'), 'binary_expr')
    assert.equal(field(left, 'operator'), '&&')
    assert.equal(field(field(left, 'left'), 'type'), 'number')
    assert.equal(field(field(left, 'left'), 'value'), 0)
    assert.equal(field(field(left, 'right'), 'type'), 'number')
    assert.equal(field(field(left, 'right'), 'value'), 0)
  })
  check(sql, 'right operand of || is number 1', () => {
    const right = field(exprOfFirstColumn(sql), 'right')
    assert.equal(field(right, 'type'), 'number')
    assert.equal(field(right, 'value'), 1)
  })
}

// (b) TRIM takes one argument in this grammar. MySQL 8.4 rejects an empty list or a comma list.
for (const sql of ['SELECT TRIM()', 'SELECT TRIM(a,b)']) {
  check(sql, 'rejected by MySQL 8.4, so the parser throws', () => {
    assert.throws(() => parser.parse(sql, OPT))
  })
}
check('SELECT TRIM(a)', 'single argument parses', () => {
  assert.doesNotThrow(() => parser.parse('SELECT TRIM(a)', OPT))
})

// (c) CREATE TABLE ... AS needs a query. The query is optional only in the rejected forms.
check('CREATE TABLE t AS', 'AS with no query throws', () => {
  assert.throws(() => parser.parse('CREATE TABLE t AS', OPT))
})
check('CREATE TABLE t AS SELECT 1', 'AS with a query parses', () => {
  assert.doesNotThrow(() => parser.parse('CREATE TABLE t AS SELECT 1', OPT))
})

// (d) CHARACTER VARYING. A comment between CHARACTER and VARYING does not change the data type.
// The data type node is the first object below create_definitions that has a dataType key.
function findDataTypeNode(node: unknown): unknown {
  if (node === null || typeof node !== 'object') return undefined
  if (!Array.isArray(node) && 'dataType' in (node as object)) return node
  for (const value of Object.values(node as object)) {
    const found = findDataTypeNode(value)
    if (found !== undefined) return found
  }
  return undefined
}
{
  const plain = 'CREATE TABLE t (c CHARACTER)'
  const commented = 'CREATE TABLE t (c CHARACTER /* varying */)'
  check(commented, 'CHARACTER /* varying */ has the same dataType as CHARACTER', () => {
    const want = findDataTypeNode(astOf(plain))
    const got = findDataTypeNode(astOf(commented))
    assert.notEqual(want, undefined, `no dataType node found in ${JSON.stringify(plain)}`)
    assert.deepStrictEqual(got, want)
  })
  check('CREATE TABLE t (c CHARACTER VARYING)', 'CHARACTER VARYING without a length throws', () => {
    assert.throws(() => parser.parse('CREATE TABLE t (c CHARACTER VARYING)', OPT))
  })
  const withLength = 'CREATE TABLE t (c CHARACTER VARYING(10))'
  check(withLength, 'CHARACTER VARYING(10) parses with dataType and length', () => {
    const node = findDataTypeNode(astOf(withLength))
    assert.notEqual(node, undefined, 'no dataType node found')
    assert.equal(field(node, 'dataType'), 'CHARACTER VARYING')
    assert.equal(field(node, 'length'), 10)
  })
}

// (e) Mixed union. The head node is the first branch. LIMIT and ORDER BY that follow a parenthesized
// branch belong to the head (_limit, _orderby). Clauses after a bare last branch stay on that branch.
const limitValue = (limit: unknown): unknown => field(limit, 'value')
{
  const sql = '(SELECT 2) UNION ALL SELECT 1 LIMIT 1'
  check(sql, 'head _limit holds 1', () => {
    const head = astOf(sql)
    assert.deepStrictEqual(limitValue(field(head, '_limit')), [{ type: 'number', value: 1 }])
  })
  check(sql, 'last branch has no limit', () => {
    assert.equal(field(field(astOf(sql), '_next'), 'limit') ?? null, null)
  })
}
{
  const sql = '(SELECT 2) UNION ALL SELECT 1 ORDER BY 1 LIMIT 1'
  check(sql, 'head has _orderby and _limit', () => {
    const head = astOf(sql)
    assert.notEqual(field(head, '_orderby') ?? null, null)
    assert.deepStrictEqual(limitValue(field(head, '_limit')), [{ type: 'number', value: 1 }])
  })
  check(sql, 'last branch has no orderby or limit', () => {
    const last = field(astOf(sql), '_next')
    assert.equal(field(last, 'orderby') ?? null, null)
    assert.equal(field(last, 'limit') ?? null, null)
  })
}
{
  const sql = '(SELECT 2 LIMIT 5) UNION ALL SELECT 1 LIMIT 1'
  check(sql, 'head limit is 5 and head _limit is 1', () => {
    const head = astOf(sql)
    assert.deepStrictEqual(limitValue(field(head, 'limit')), [{ type: 'number', value: 5 }])
    assert.deepStrictEqual(limitValue(field(head, '_limit')), [{ type: 'number', value: 1 }])
  })
}
{
  const sql = 'SELECT 2 UNION ALL SELECT 1 ORDER BY 1 LIMIT 1'
  check(sql, 'no head _limit, clauses stay on the last branch', () => {
    const head = astOf(sql)
    assert.equal(field(head, '_limit') ?? null, null)
    const last = field(head, '_next')
    assert.notEqual(field(last, 'orderby') ?? null, null)
    assert.deepStrictEqual(limitValue(field(last, 'limit')), [{ type: 'number', value: 1 }])
  })
}

// (f) Nested query wrappers carry no tableList or columnList. Only the statement root does.
const NESTED_SQL = [
  'SELECT x FROM (SELECT x FROM t) s',
  'WITH c AS (SELECT x FROM t) SELECT x FROM c',
  'SELECT (SELECT x FROM t)',
  'SELECT 1; SELECT x FROM (SELECT x FROM t) s',
]
const LIST_KEYS = ['tableList', 'columnList']

// Returns every object with type 'select' below the given roots, excluding the roots themselves.
function nestedSelects(value: unknown, roots: unknown[], out: object[] = [], seen = new Set<unknown>()): object[] {
  if (value === null || typeof value !== 'object' || seen.has(value)) return out
  seen.add(value)
  if (!Array.isArray(value) && field(value, 'type') === 'select' && !roots.includes(value)) out.push(value)
  for (const child of Object.values(value)) nestedSelects(child, roots, out, seen)
  return out
}

for (const sql of NESTED_SQL) {
  check(sql, 'nested select wrappers have no own tableList or columnList', () => {
    const ast = parser.astify(sql, OPT)
    const roots = Array.isArray(ast) ? ast : [ast]
    const nested = nestedSelects(ast, roots)
    assert.ok(nested.length >= 1, 'expected at least one nested select wrapper')
    for (const node of nested) {
      for (const key of LIST_KEYS) {
        assert.equal(Object.prototype.hasOwnProperty.call(node, key), false, `nested select has own ${key}`)
      }
    }
  })
  check(sql, 'parse() top-level lists still report t and x', () => {
    const got = parser.parse(sql, OPT)
    assert.ok(got.tableList.includes('select::null::t'), `tableList is ${JSON.stringify(got.tableList)}`)
    assert.ok(got.columnList.includes('select::null::x'), `columnList is ${JSON.stringify(got.columnList)}`)
  })
}
{
  const sql = 'SELECT x FROM (SELECT x FROM t) s'
  check(sql, 'tableList() reports select::null::t', () => {
    assert.ok(parser.tableList(sql, OPT).includes('select::null::t'))
  })
  check(sql, 'columnList() reports select::null::x', () => {
    assert.ok(parser.columnList(sql, OPT).includes('select::null::x'))
  })
  check(sql, 'whiteListCheck passes when select::null::t is allowed', () => {
    assert.doesNotThrow(() => parser.whiteListCheck(sql, ['select::null::t'], OPT))
  })
  check(sql, 'whiteListCheck throws when select::null::t is not in the allow list', () => {
    assert.throws(() => parser.whiteListCheck(sql, ['select::null::other'], OPT), /select::null::t/)
  })
}

// (g) Inputs checked against MySQL 8.4 (accept = no 1064, reject = 1064). Both release and Peggy
// bundles agree with MySQL on every row. TRIM with a column name is accepted by MySQL and fails
// only at execution (1054), so it counts as a parse success here.
const MYSQL_VERDICTS: Array<[string, boolean]> = [
  ['CREATE TABLE t2 IGNORE', false],
  ['CREATE TABLE t3 REPLACE', false],
  ['CREATE TABLE t4 IGNORE AS SELECT 1', true],
  ['CREATE TABLE t5 REPLACE AS SELECT 1', true],
  ['SELECT TRIM("a,b")', true],
  ["SELECT TRIM(BOTH 'x' FROM a)", true],
  ['SELECT TRIM(LEADING FROM a)', true],
]
for (const [sql, accepted] of MYSQL_VERDICTS) {
  check(sql, accepted ? 'MySQL 8.4 accepts, parser parses' : 'MySQL 8.4 rejects (1064), parser throws', () => {
    if (accepted) assert.doesNotThrow(() => parser.parse(sql, OPT))
    else assert.throws(() => parser.parse(sql, OPT))
  })
}

if (failures > 0) {
  console.error(`corrections: ${failures} check(s) failed, ${checks} passed`)
  console.error('rerun: node --import tsx difftest/corrections.mts [build]')
  process.exit(1)
}
console.log(`corrections checks passed: ${checks}`)

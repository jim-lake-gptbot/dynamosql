import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { assertType } from './assert-type'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'
import {
  isAST,
  isDelete,
  isSelect,
  isTableColumnAst,
  isUpdate,
  isExtractFunc,
  isAssign,
  isFulltextSearch,
  isBinary,
} from './types.guard.ts'

// Expression nodes used in WHERE, HAVING and ORDER BY: EXTRACT, parenthesized assignment and
// MATCH ... AGAINST. Each positive case checks the statement guard, the expression guard and the
// field values, with the same assertions on both the release build and the Peggy-only build. The
// Peggy build is also the reference for every AST that is compared directly.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function astOf(sql: string): Record<string, unknown> {
  return parser.astify(sql, opts) as Record<string, unknown>
}

function parsedAstOf(sql: string): Record<string, unknown> {
  return (parser.parse(sql, opts) as { ast: Record<string, unknown> }).ast
}

function assertRejected(sql: string): void {
  assert.throws(() => parser.astify(sql, opts), undefined, sql)
  assert.throws(() => parser.parse(sql, opts), undefined, sql)
}

function clauseOf(ast: Record<string, unknown>, clause: 'where' | 'having' | 'orderby'): unknown {
  if (clause === 'orderby') {
    const list = ast.orderby as Array<{ expr: unknown }>
    return list[0].expr
  }
  return ast[clause]
}

// Group A. Expression forms crossed with the statement positions.
const EXTRACT_PARAM = 'EXTRACT(YEAR FROM ?)'
const EXTRACT_COLUMN = 'EXTRACT(YEAR FROM d)'
const ASSIGN_NAMED = '(@x := ?)'
const ASSIGN_NUMERIC = '(@01 := ?)'

const POSITIONS: Array<{ sql: (e: string) => string, clause: 'where' | 'having' | 'orderby', statement: 'select' | 'update' | 'delete' }> = [
  { sql: (e) => `SELECT * FROM t WHERE ${e}`, clause: 'where', statement: 'select' },
  { sql: (e) => `UPDATE t SET a = 1 WHERE ${e}`, clause: 'where', statement: 'update' },
  { sql: (e) => `DELETE FROM t WHERE ${e}`, clause: 'where', statement: 'delete' },
  { sql: (e) => `SELECT a FROM t GROUP BY a HAVING ${e}`, clause: 'having', statement: 'select' },
  { sql: (e) => `SELECT a FROM t ORDER BY ${e}`, clause: 'orderby', statement: 'select' },
]

function assertStatementGuard(ast: Record<string, unknown>, statement: 'select' | 'update' | 'delete') {
  assertType(isAST, ast)
  if (statement === 'select') assertType(isSelect, ast)
  if (statement === 'update') assertType(isUpdate, ast)
  if (statement === 'delete') assertType(isDelete, ast)
}

test('EXTRACT(YEAR FROM ?) in WHERE, HAVING and ORDER BY passes the statement guard and fields', () => {
  for (const position of POSITIONS) {
    for (const [expr, source] of [[EXTRACT_PARAM, { type: 'origin', value: '?' }], [EXTRACT_COLUMN, { type: 'column_ref', table: null, column: 'd', collate: null }]] as const) {
      const sql = position.sql(expr)
      const ast = astOf(sql)
      assertStatementGuard(ast, position.statement)
      const node = clauseOf(ast, position.clause) as Record<string, unknown>
      assertType(isExtractFunc, node, sql)
      assert.strictEqual(node.type, 'extract', sql)
      assert.deepStrictEqual(node.args, { field: 'YEAR', source }, sql)
      assert.deepStrictEqual(clauseOf(peggyAstOf(sql), position.clause), node, sql)
    }
  }
})

test('(@x := ?) and (@01 := ?) in WHERE, HAVING and ORDER BY pass the statement guard and fields', () => {
  for (const position of POSITIONS) {
    for (const [expr, name] of [[ASSIGN_NAMED, 'x'], [ASSIGN_NUMERIC, '01']] as const) {
      const sql = position.sql(expr)
      const ast = astOf(sql)
      assertStatementGuard(ast, position.statement)
      const node = clauseOf(ast, position.clause) as Record<string, unknown>
      assertType(isAssign, node, sql)
      assert.strictEqual(node.symbol, ':=', sql)
      assert.strictEqual(node.parentheses, true, sql)
      const left = node.left as Record<string, unknown>
      assert.strictEqual(left.type, 'var', sql)
      assert.strictEqual(left.name, name, sql)
      assert.strictEqual(left.prefix, '@', sql)
      assert.deepStrictEqual(left.members, [], sql)
      assert.deepStrictEqual(node.right, { type: 'origin', value: '?' }, sql)
      assert.deepStrictEqual(clauseOf(peggyAstOf(sql), position.clause), node, sql)
    }
  }
})

test('the JOIN ON control accepts the same expression nodes', () => {
  const extract = astOf(`SELECT a FROM t JOIN u ON ${EXTRACT_PARAM}`)
  assertType(isSelect, extract)
  const on = (extract.from as Array<Record<string, unknown>>)[1].on
  assertType(isExtractFunc, on)
  const assign = astOf(`SELECT a FROM t JOIN u ON ${ASSIGN_NAMED}`)
  assertType(isSelect, assign)
  const onAssign = (assign.from as Array<Record<string, unknown>>)[1].on
  assertType(isAssign, onAssign)
})

test('parse() wraps a statement whose EXTRACT or assignment guards pass as a table-column AST', () => {
  for (const position of POSITIONS) {
    for (const expr of [EXTRACT_PARAM, ASSIGN_NAMED]) {
      const result = parser.parse(position.sql(expr), opts)
      assertType(isTableColumnAst, result, position.sql(expr))
      assertType(isAST, result.ast, position.sql(expr))
    }
  }
})

test('a malformed EXTRACT or assignment is rejected in every position', () => {
  for (const position of POSITIONS) {
    for (const expr of ['EXTRACT(YEAR FROM)', 'EXTRACT(YEAR FROM ?', '(@x := )', '(@x := ?']) {
      assertRejected(position.sql(expr))
    }
  }
})

test('parameter markers in group A reach the same fields with mixed case, comments and whitespace', () => {
  const ast = astOf('select * from t where extract( year /* unit */ from ? ) ')
  assertType(isSelect, ast)
  const node = ast.where as Record<string, unknown>
  assert.strictEqual((node.args as Record<string, unknown>).field, 'year')
  assert.deepStrictEqual((node.args as Record<string, unknown>).source, { type: 'origin', value: '?' })
})

test('the parser stays reusable after a failing EXTRACT statement', () => {
  assert.throws(() => parser.astify('SELECT * FROM t WHERE EXTRACT(YEAR FROM ?', opts))
  const ast = astOf('SELECT * FROM t WHERE EXTRACT(YEAR FROM ?)')
  assertType(isSelect, ast)
  assertType(isExtractFunc, ast.where)
})

test('location mode puts loc on the extract node', () => {
  const result = parser.parse('SELECT * FROM t WHERE EXTRACT(YEAR FROM ?)', { ...opts, parseOptions: { includeLocations: true } }) as { ast: Record<string, unknown> }
  const node = (result.ast).where as Record<string, unknown>
  assertType(isExtractFunc, node)
  assert.ok(node.loc, 'loc is present')
})

// ORDER BY is left out of the round trip. Sqlify adds ` ASC` to an ORDER BY item, so the reparsed
// AST differs on both builds (pre-existing).
test('sqlify of EXTRACT and assignment statements reparses to the same AST', () => {
  for (const position of POSITIONS) {
    if (position.clause === 'orderby') continue
    for (const expr of [EXTRACT_PARAM, ASSIGN_NAMED]) {
      const sql = position.sql(expr)
      const ast = astOf(sql)
      const text = parser.sqlify(ast, opts)
      assert.deepStrictEqual(plain(astOf(text)), plain(ast), sql)
    }
  }
})

// Group B. MATCH ... AGAINST in HAVING and ORDER BY, and the expression narrowing.
test('MATCH(a) AGAINST (?) in HAVING gives a fulltext_search node', () => {
  const ast = astOf('SELECT a FROM t GROUP BY a HAVING MATCH(a) AGAINST (?)')
  assertType(isSelect, ast)
  const node = ast.having as Record<string, unknown>
  assertType(isFulltextSearch, node)
  assert.strictEqual(node.match, 'match')
  assert.strictEqual(node.against, 'against')
  assert.deepStrictEqual(node.expr, { type: 'origin', value: '?' })
  assert.strictEqual(node.mode, null)
})

test('MATCH(a) AGAINST (?) in ORDER BY wraps the fulltext_search node in an order item', () => {
  const ast = astOf('SELECT a FROM t ORDER BY MATCH(a) AGAINST (?)')
  assertType(isSelect, ast)
  const order = (ast.orderby as Array<Record<string, unknown>>)[0]
  assertType(isFulltextSearch, order.expr)
  assert.strictEqual((order.expr as Record<string, unknown>).match, 'match')
  assert.strictEqual(order.type, null)
})

test('MATCH in a WHERE clause is still a fulltext_search and not a binary node', () => {
  const ast = astOf('SELECT a FROM t WHERE MATCH(a) AGAINST (?)')
  assertType(isSelect, ast)
  assertType(isFulltextSearch, ast.where)
  assert.strictEqual(isBinary(ast.where), false)
})

test('MATCH with a mode keeps the mode origin node', () => {
  const ast = astOf("SELECT a FROM t GROUP BY a HAVING MATCH(a) AGAINST (? IN BOOLEAN MODE)")
  assertType(isSelect, ast)
  const node = ast.having as Record<string, unknown>
  assertType(isFulltextSearch, node)
  assert.deepStrictEqual(node.mode, { type: 'origin', value: 'IN BOOLEAN MODE' })
})

test('MATCH with an empty AGAINST list is rejected in HAVING and ORDER BY', () => {
  assertRejected('SELECT a FROM t GROUP BY a HAVING MATCH(a) AGAINST ()')
  assertRejected('SELECT a FROM t ORDER BY MATCH(a) AGAINST ()')
})

test('group A and group B results agree between the release build and Peggy', () => {
  for (const sql of [
    'SELECT * FROM t WHERE EXTRACT(YEAR FROM ?)',
    'SELECT * FROM t WHERE (@01 := ?)',
    'SELECT a FROM t GROUP BY a HAVING MATCH(a) AGAINST (?)',
    'SELECT a FROM t ORDER BY MATCH(a) AGAINST (?)',
  ]) {
    assert.deepStrictEqual(astOf(sql), peggyAstOf(sql), sql)
  }
})

// (@x := ?) is not in this list. The fast build hands it to Peggy (scan:character on ':'), so it is
// covered by the equality tests above instead.
test('the EXTRACT forms the fast build supports stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
  const fastOnly = [
    'SELECT * FROM t WHERE EXTRACT(YEAR FROM ?)',
    'SELECT * FROM t WHERE EXTRACT(YEAR FROM d)',
    'DELETE FROM t WHERE EXTRACT(YEAR FROM ?)',
    'UPDATE t SET a = 1 WHERE EXTRACT(YEAR FROM ?)',
  ]
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(fastOnly)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

function peggyAstOf(sql: string): Record<string, unknown> {
  return (peggy.parse(sql, opts) as { ast: Record<string, unknown> }).ast
}

// Drops keys whose value is undefined. Reparsed sqlify output omits them, and they carry no AST content.
function plain<T>(value: T): T {
  return JSON.parse(JSON.stringify(value)) as T
}

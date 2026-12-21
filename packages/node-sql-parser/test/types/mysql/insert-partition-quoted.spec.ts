import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'
import { isInsert_Replace, isLoadData } from './types.guard.ts'

// INSERT, REPLACE and LOAD DATA partition lists. The parser returns partition names as strings in
// source order, for quoted and bare names alike. Expected values are literals.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

type Node = Record<string, unknown>

function bothPartitions(sql: string): void {
  assert.deepStrictEqual((parser.astify(sql, opts) as Node).partition, (peggy.astify(sql, opts) as Node).partition, sql)
}

function assertSyntaxError(fn: () => unknown, sql: string): void {
  assert.throws(fn, (e: unknown) => e instanceof Error && e.name === 'SyntaxError', sql)
}

// Each row: the statement, the exact partition array the parser must return.
const PARTITION_ROWS: Array<[string, string[]]> = [
  ['INSERT INTO t PARTITION (p0) VALUES (1)', ['p0']],
  ['INSERT INTO `t` PARTITION(`p0`) VALUES (1)', ['p0']],
  ['INSERT INTO t PARTITION (p0, p1) (id) VALUES (1)', ['p0', 'p1']],
  ['INSERT INTO t PARTITION (`p0`, `p1`) (id) VALUES (1)', ['p0', 'p1']],
  ['INSERT INTO t PARTITION (`p0`, p1, `p2`) SET id = 1', ['p0', 'p1', 'p2']],
  ['INSERT INTO t PARTITION (`p0``x`) VALUES (1)', ['p0``x']],
  ['INSERT INTO t PARTITION (p0, `p0`) VALUES (1)', ['p0', 'p0']],
  ['INSERT IGNORE INTO t PARTITION (`p0`) (id) VALUES (1)', ['p0']],
  ['INSERT t PARTITION (`p0`) VALUES (1)', ['p0']],
  ['REPLACE INTO t PARTITION (p0) VALUES (1)', ['p0']],
  ['REPLACE INTO `t` PARTITION(`p0`) (id, name) VALUES (1, \'John\')', ['p0']],
  ['REPLACE INTO t PARTITION (`p0`, p1) SET id = 1', ['p0', 'p1']],
  ['LOAD DATA INFILE \'/tmp/data.csv\' INTO TABLE t PARTITION (p0, p1)', ['p0', 'p1']],
  ['LOAD DATA INFILE \'/tmp/data.csv\' INTO TABLE `t` PARTITION(`p0`, `p1`)', ['p0', 'p1']],
  ['LOAD DATA INFILE \'/tmp/data.csv\' INTO TABLE t PARTITION (`p0`, p1)', ['p0', 'p1']],
]

for (const [sql, expected] of PARTITION_ROWS) {
  test(`partition names are exact strings: ${sql}`, () => {
    const ast = parser.astify(sql, opts) as Node
    assert.deepStrictEqual(ast.partition, expected, sql)
    bothPartitions(sql)
  })
}

test('the statement guards accept the parsed INSERT, REPLACE and LOAD DATA and their reparse', () => {
  for (const [sql] of PARTITION_ROWS) {
    const ast = parser.astify(sql, opts)
    const guard = (ast as Node).type === 'load_data' ? isLoadData : isInsert_Replace
    assert.equal(guard(ast), true, sql)
    const printed = parser.sqlify(ast, opts)
    const reparsed = parser.astify(printed, opts)
    assert.equal(guard(reparsed), true, printed)
    assert.deepStrictEqual((reparsed as Node).partition, (ast as Node).partition, printed)
  }
})

test('printed partition SQL is stable across a second print', () => {
  for (const [sql] of PARTITION_ROWS) {
    const printed = parser.sqlify(parser.astify(sql, opts), opts)
    const again = parser.sqlify(parser.astify(printed, opts), opts)
    assert.equal(again, printed, sql)
  }
})

test('the quoted form that the formatter prints parses to the same partition strings as the bare form', () => {
  const bare = parser.astify('INSERT INTO t PARTITION (p0) VALUES (1)', opts) as Node
  const quoted = parser.astify('INSERT INTO `t` PARTITION(`p0`) VALUES (1)', opts) as Node
  assert.deepStrictEqual(quoted.partition, bare.partition)
  assert.deepStrictEqual(quoted.partition, ['p0'])
})

test('no clause leaves the partition field out of the INSERT and LOAD DATA results', () => {
  const ast = parser.astify('INSERT INTO t VALUES (1)', opts) as Node
  assert.equal(ast.partition, null)
  assert.equal(isInsert_Replace(ast), true)
})

test('padded hint plus quoted partition list keeps both', () => {
  const sql = 'INSERT /*+ QB_NAME( x ) */ INTO `t` PARTITION ( `p0` , p1 ) VALUES (1)'
  const ast = parser.astify(sql, opts) as Node
  assert.deepStrictEqual(ast.partition, ['p0', 'p1'], sql)
  assert.deepStrictEqual(ast.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'x' }], sql)
  bothPartitions(sql)
  assert.equal(isInsert_Replace(ast), true)
})

test('partition names do not leak into column metadata', () => {
  for (const sql of [
    'INSERT INTO `t` PARTITION(`p0`, p1) VALUES (1)',
    'REPLACE INTO t PARTITION (`p0`) (id) VALUES (1)',
  ]) {
    const { columnList } = parser.parse(sql, opts)
    for (const entry of columnList) {
      assert.equal(entry.includes('p0'), false, `${sql}: ${entry}`)
      assert.equal(entry.includes('p1'), false, `${sql}: ${entry}`)
    }
  }
})

test('a mutated expr_list partition fails the INSERT guard', () => {
  const ast = parser.astify('INSERT INTO t PARTITION (p0) VALUES (1)', opts) as Node
  ast.partition = [{ type: 'expr_list', value: [{ type: 'column_ref', table: null, column: 'p0' }] }]
  assert.equal(isInsert_Replace(ast), false)
})

test('a mutated expr_list partition fails the LOAD DATA guard', () => {
  const ast = parser.astify('LOAD DATA INFILE \'/tmp/data.csv\' INTO TABLE t PARTITION (p0)', opts) as Node
  ast.partition = [{ type: 'expr_list', value: [{ type: 'column_ref', table: null, column: 'p0' }] }]
  assert.equal(isLoadData(ast), false)
})

// Forms MySQL 8.4 rejects with error 1064 (syntax), checked against the server in zz_parser_chk.
const REJECTED: string[] = [
  'INSERT INTO a PARTITION () VALUES (1)',
  'INSERT INTO a PARTITION (p0,) VALUES (1)',
  'INSERT INTO a PARTITION (1+1) VALUES (1)',
  'REPLACE INTO a PARTITION () VALUES (1)',
  'REPLACE INTO a PARTITION (p0,) VALUES (1)',
  'REPLACE INTO a PARTITION (1+1) VALUES (1)',
  'LOAD DATA INFILE \'/nonexistent\' INTO TABLE a PARTITION (p0,)',
  'LOAD DATA INFILE \'/nonexistent\' INTO TABLE a PARTITION (1+1)',
]

for (const sql of REJECTED) {
  test(`rejected with a syntax error, not a crash: ${sql}`, () => {
    assertSyntaxError(() => parser.astify(sql, opts), sql)
    assertSyntaxError(() => peggy.astify(sql, opts), sql)
  })
}

// MySQL 8.4 rejects an empty LOAD DATA partition list with error 1064. The release and standalone
// builds both accept it and return no partition. This test records that gap and fails until the
// grammar rejects the form.
test('LOAD DATA with an empty partition list is a syntax error (MySQL 8.4 rejects it with 1064)', () => {
  const sql = 'LOAD DATA INFILE \'/nonexistent\' INTO TABLE a PARTITION ()'
  assertSyntaxError(() => parser.astify(sql, opts), sql)
  assertSyntaxError(() => peggy.astify(sql, opts), sql)
})

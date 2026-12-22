import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Type sizes and the UNSIGNED and ZEROFILL suffixes on numeric columns. The Peggy build is the
// reference for deep equality. The hand-written expectations come from the MySQL 8.4 syntax.

const opts = { database: 'MySQL' }

function columnType(sql: string): Record<string, unknown> {
  const ast = new Parser().astify(sql, opts) as { create_definitions: { definition: Record<string, unknown> }[] }
  return ast.create_definitions[0].definition
}

function assertRejected(sql: string): void {
  assert.throws(() => new Parser().astify(sql, opts), undefined, sql)
}

// Each accepted form must match Peggy exactly. Each form is a complete CREATE TABLE statement.
const SAME_AS_PEGGY = [
  'CREATE TABLE t (score FLOAT(7, 4))',
  'CREATE TABLE t (id TINYINT(3))',
  'CREATE TABLE t (price FLOAT(10) UNSIGNED)',
  'CREATE TABLE t (price DOUBLE(10,2) UNSIGNED)',
  'CREATE TABLE t (price REAL(10,2) UNSIGNED)',
  'CREATE TABLE t (id BIGINT(20) UNSIGNED ZEROFILL)',
  'CREATE TABLE t (x INT(10) UNSIGNED ZEROFILL)',
  'CREATE TABLE t (x INT ZEROFILL UNSIGNED)',
  'CREATE TABLE t (x DECIMAL(10,2) ZEROFILL)',
  'CREATE TABLE t (x FLOAT(7,4) UNSIGNED ZEROFILL)',
  'CREATE TABLE t (x YEAR(4))',
  'CREATE TABLE t (x YEAR(4) UNSIGNED)',
]

test('numeric type sizes and suffixes match Peggy exactly', () => {
  for (const sql of SAME_AS_PEGGY) {
    const fast = new Parser().astify(sql, opts)
    const peggy = new PeggyParser().astify(sql, opts)
    assert.deepStrictEqual(fast, peggy, sql)
  }
})

test('DECIMAL and INT sizes keep the length, scale and suffix order', () => {
  assert.deepStrictEqual(columnType('CREATE TABLE t (x DECIMAL(10,2) ZEROFILL)'), {
    dataType: 'DECIMAL',
    length: 10,
    scale: 2,
    parentheses: true,
    suffix: ['ZEROFILL'],
  })
  // UNSIGNED and ZEROFILL come out in sorted order whichever way the source writes them.
  assert.deepStrictEqual(columnType('CREATE TABLE t (x INT ZEROFILL UNSIGNED)').suffix, ['UNSIGNED', 'ZEROFILL'])
})

test('FLOAT and DOUBLE scale and UNSIGNED keep their values', () => {
  assert.deepStrictEqual(columnType('CREATE TABLE t (score FLOAT(7, 4))'), {
    dataType: 'FLOAT',
    length: 7,
    scale: 4,
    parentheses: true,
    suffix: [],
  })
  assert.deepStrictEqual(columnType('CREATE TABLE t (price DOUBLE(10,2) UNSIGNED)').suffix, ['UNSIGNED'])
})

test('YEAR keeps its width of 4 and takes UNSIGNED', () => {
  assert.deepStrictEqual(columnType('CREATE TABLE t (x YEAR(4))'), {
    dataType: 'YEAR',
    length: 4,
    parentheses: true,
    suffix: [],
  })
  assert.deepStrictEqual(columnType('CREATE TABLE t (x YEAR(4) UNSIGNED)').suffix, ['UNSIGNED'])
})

// Each of these is rejected by MySQL 8.4 (ERROR 1064 or 1818). Both parsers must reject them.
const MYSQL_REJECTED = [
  'CREATE TABLE t (x DOUBLE(10))',
  'CREATE TABLE t (x REAL(10))',
  'CREATE TABLE t (x YEAR(10))',
  'CREATE TABLE t (x DOUBLE(10) ZEROFILL)',
  'CREATE TABLE t (x DATE(10))',
]

test('sizes and suffixes that MySQL 8.4 rejects are errors', () => {
  for (const sql of MYSQL_REJECTED) assertRejected(sql)
})

// These run with MYSQL_FAST_ONLY_TRAP=1 in a child process, so a Peggy fallback throws and fails.
test('numeric size forms stay on the fast path', () => {
  const sqls = [
    'CREATE TABLE t (x INT(10) UNSIGNED ZEROFILL)',
    'CREATE TABLE t (x FLOAT(7, 4))',
    'CREATE TABLE t (x DOUBLE(10,2) UNSIGNED)',
    'CREATE TABLE t (x YEAR(4))',
  ]
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(sqls)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

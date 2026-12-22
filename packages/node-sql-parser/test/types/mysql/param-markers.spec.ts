import { test } from 'node:test';
import assert from 'node:assert';
import { createRequire } from 'module';
import { assertType } from './assert-type';
import { Parser } from './parser-loader.mjs';
import { isSelect, isBinary, isInsert_Replace, isUpdate, isDelete } from './types.guard.ts';

// Peggy-only bundle, used as the reference for every deep-equality check. The loader's build may
// be the fast release, so this is loaded directly.
const require = createRequire(import.meta.url);
const { Parser: PeggyParser } = require('../../../bench-results/peggy-build/mysql.js');

const opts = { database: 'MySQL' };
const parser = new Parser();
const peggy = new PeggyParser();

function astOf(sql: string) {
  return parser.astify(sql, opts);
}

function assertSameAsPeggy(sql: string) {
  const fast = parser.astify(sql, opts);
  const ref = peggy.astify(sql, opts);
  assert.deepStrictEqual(fast, ref, sql);
  const fastParse = parser.parse(sql, opts);
  const refParse = peggy.parse(sql, opts);
  assert.deepStrictEqual(fastParse, refParse, sql);
}

function assertRejected(sql: string) {
  assert.throws(() => parser.astify(sql, opts), undefined, sql);
  assert.throws(() => parser.parse(sql, opts), undefined, sql);
}

const MARKER = { type: 'origin', value: '?' };

test('six marker examples produce the expected AST', () => {
  const select1 = astOf('SELECT ?');
  assertType(isSelect, select1);
  assert.deepStrictEqual(select1.columns, [{ expr: MARKER, as: null }]);

  const whereEq = astOf('SELECT * FROM t WHERE id = ?');
  assertType(isSelect, whereEq);
  assertType(isBinary, whereEq.where);
  assert.strictEqual(whereEq.where.operator, '=');
  assert.deepStrictEqual(whereEq.where.right, MARKER);

  const insert = astOf('INSERT INTO t (a) VALUES (?)');
  assertType(isInsert_Replace, insert);
  assert.deepStrictEqual(insert.values.values[0].value, [MARKER]);

  const update = astOf('UPDATE t SET a = ? WHERE b = ?');
  assertType(isUpdate, update);
  assert.deepStrictEqual(update.set[0].value, MARKER);
  assertType(isBinary, update.where);
  assert.deepStrictEqual(update.where.right, MARKER);

  const del = astOf('DELETE FROM t WHERE id = ?');
  assertType(isDelete, del);
  assertType(isBinary, del.where);
  assert.deepStrictEqual(del.where.right, MARKER);

  const limit = astOf('SELECT * FROM t LIMIT ?');
  assertType(isSelect, limit);
  assert.deepStrictEqual(limit.limit, { seperator: '', value: [MARKER] });
});

test('marker examples match Peggy on astify and parse', () => {
  for (const sql of [
    'SELECT ?',
    'SELECT * FROM t WHERE id = ?',
    'INSERT INTO t (a) VALUES (?)',
    'UPDATE t SET a = ? WHERE b = ?',
    'DELETE FROM t WHERE id = ?',
    'SELECT * FROM t LIMIT ?',
  ]) {
    assertSameAsPeggy(sql);
  }
});

test('markers in multi-row VALUES keep row and column order', () => {
  const sql = 'INSERT INTO t (a, b) VALUES (?, ?), (?, 7)';
  const ast = astOf(sql);
  assertType(isInsert_Replace, ast);
  assert.deepStrictEqual(ast.values.values[0].value, [MARKER, MARKER]);
  assert.deepStrictEqual(ast.values.values[1].value[0], MARKER);
  assert.strictEqual(ast.values.values[1].value[1].value, 7);
  assertSameAsPeggy(sql);
});

test('markers in IN lists keep their order', () => {
  const sql = 'SELECT * FROM t WHERE a IN (?, ?, 3)';
  const ast = astOf(sql);
  assertType(isSelect, ast);
  assertType(isBinary, ast.where);
  assert.strictEqual(ast.where.operator, 'IN');
  assert.deepStrictEqual(ast.where.right.value.slice(0, 2), [MARKER, MARKER]);
  assertSameAsPeggy(sql);
});

test('markers in comparisons, arithmetic and nested queries', () => {
  const cmp = astOf('SELECT * FROM t WHERE a > ? AND b < ?');
  assertType(isSelect, cmp);
  assertType(isBinary, cmp.where);
  assert.strictEqual(cmp.where.operator, 'AND');
  assert.deepStrictEqual(cmp.where.left.right, MARKER);
  assert.deepStrictEqual(cmp.where.right.right, MARKER);

  const arith = astOf('SELECT ? * 2 + ?');
  assertType(isSelect, arith);
  assertType(isBinary, arith.columns[0].expr);
  assert.strictEqual(arith.columns[0].expr.operator, '+');
  assert.deepStrictEqual(arith.columns[0].expr.right, MARKER);
  assert.deepStrictEqual(arith.columns[0].expr.left.left, MARKER);

  const nested = 'SELECT * FROM (SELECT ? AS x) AS s WHERE y = ?';
  const nestedAst = astOf(nested);
  assertType(isSelect, nestedAst);
  assertSameAsPeggy(nested);

  for (const sql of [
    'SELECT * FROM t WHERE a > ? AND b < ?',
    'SELECT ? * 2 + ?',
    'SELECT * FROM t WHERE ? = ?',
    'SELECT * FROM t WHERE x = ? + ?',
  ]) {
    assertSameAsPeggy(sql);
  }
});

test('LIMIT and OFFSET accept markers and literals in every mix', () => {
  const cases: Array<[string, { seperator: string, value: unknown[] }]> = [
    ['SELECT * FROM t LIMIT ?', { seperator: '', value: [MARKER] }],
    ['SELECT * FROM t LIMIT ?, ?', { seperator: ',', value: [MARKER, MARKER] }],
    ['SELECT * FROM t LIMIT 1, ?', { seperator: ',', value: [{ type: 'number', value: 1 }, MARKER] }],
    ['SELECT * FROM t LIMIT ?, 5', { seperator: ',', value: [MARKER, { type: 'number', value: 5 }] }],
    ['SELECT * FROM t LIMIT ? OFFSET ?', { seperator: 'offset', value: [MARKER, MARKER] }],
    ['SELECT * FROM t LIMIT ? OFFSET 2', { seperator: 'offset', value: [MARKER, { type: 'number', value: 2 }] }],
  ];
  for (const [sql, expected] of cases) {
    const ast = astOf(sql);
    assertType(isSelect, ast);
    assert.deepStrictEqual(ast.limit, expected, sql);
    assertSameAsPeggy(sql);
  }
});

test('parameter order is kept for repeated markers', () => {
  const ast = astOf('SELECT * FROM t WHERE a = ? AND b = ? AND c = ?');
  assertType(isSelect, ast);
  assertType(isBinary, ast.where);
  assert.deepStrictEqual(ast.where.right.right, MARKER);
  assert.deepStrictEqual(ast.where.left.right.right, MARKER);
  assertSameAsPeggy('SELECT * FROM t WHERE a = ? AND b = ? AND c = ?');
});

test('a marker inside quoted text, a quoted name or a comment keeps its meaning', () => {
  const quoted = astOf('SELECT \'?\' AS a, "?" AS b, `?` AS c FROM t WHERE d = ?');
  assertType(isSelect, quoted);
  assert.deepStrictEqual(quoted.columns[0].expr, { type: 'single_quote_string', value: '?' });
  assert.deepStrictEqual(quoted.columns[1].expr, { type: 'double_quote_string', value: '?' });
  assert.strictEqual(quoted.columns[2].expr.column, '?');
  assert.deepStrictEqual(quoted.where.right, MARKER);

  const comments = [
    'SELECT * FROM t WHERE d = ? -- ?',
    'SELECT * FROM t WHERE d = ? /* ? */',
    'SELECT * FROM t WHERE d = ? # ?',
  ];
  for (const sql of comments) {
    const ast = astOf(sql);
    assertType(isSelect, ast);
    assertType(isBinary, ast.where);
    assert.deepStrictEqual(ast.where.right, MARKER, sql);
    assertSameAsPeggy(sql);
  }
  assertSameAsPeggy('SELECT \'?\' AS a, "?" AS b, `?` AS c FROM t WHERE d = ?');
});

test('marker output is the origin node and never a literal substitute', () => {
  const ast = astOf('SELECT ? AS x FROM t');
  assertType(isSelect, ast);
  assert.strictEqual(ast.columns[0].expr.type, 'origin');
  assert.strictEqual(ast.columns[0].expr.value, '?');
  assert.strictEqual(ast.columns[0].as, 'x');
});

test('parse API returns the same marker tree and table list as Peggy', () => {
  const result = parser.parse('DELETE FROM t WHERE id = ?', opts);
  assert.deepStrictEqual(result.tableList, ['delete::null::t']);
  assertSameAsPeggy('DELETE FROM t WHERE id = ?');
});

test('COLLATE after a marker stays with Peggy', () => {
  assertSameAsPeggy('SELECT ? COLLATE utf8mb4_bin');
});

test('illegal marker positions are rejected', () => {
  assertRejected('SELECT * FROM ?');
});

test('adjacent markers are rejected', () => {
  assertRejected('SELECT ? ?');
  assertRejected('SELECT * FROM t WHERE a = ? ?');
  assertRejected('SELECT * FROM t LIMIT ? ?');
});

test('a LIMIT that repeats or a trailing LIMIT is rejected', () => {
  assertRejected('SELECT * FROM t LIMIT ? LIMIT 2');
});

test('truncated expressions with a marker are rejected', () => {
  assertRejected('SELECT ? FROM t WHERE');
  assertRejected('SELECT * FROM t WHERE id = ? AND');
});

test('parser reuses after errors on marker input', () => {
  assert.throws(() => parser.astify('SELECT ? ?', opts));
  const ast = parser.astify('SELECT * FROM t WHERE id = ?', opts);
  assertType(isSelect, ast);
  assert.deepStrictEqual(ast.where.right, MARKER);
  assert.throws(() => parser.parse('SELECT * FROM t LIMIT ? ?', opts));
  assertSameAsPeggy('SELECT * FROM t LIMIT ?, ?');
});

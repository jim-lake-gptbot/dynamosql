import { test } from 'node:test';
import assert from 'node:assert';
import { Parser } from './parser-loader.mjs';

const parser = new Parser();

function roundTrip(sql: string) {
  const ast = parser.astify(sql);
  const out = parser.sqlify(ast);
  const again = parser.astify(out);
  assert.deepStrictEqual(again, ast, sql);
}

test('COUNT(ALL a) is the same expression as COUNT(a)', () => {
  const all = parser.astify('SELECT COUNT(ALL a) FROM t').columns[0].expr;
  const plain = parser.astify('SELECT COUNT(a) FROM t').columns[0].expr;
  assert.deepStrictEqual(all, plain);
  assert.strictEqual(all.name, 'COUNT');
  assert.strictEqual(all.args.distinct, null);
});

test('COUNT(DISTINCT a, b) keeps DISTINCT and a two-value expr_list', () => {
  const expr = parser.astify('SELECT COUNT(DISTINCT a, b) FROM t').columns[0].expr;
  assert.strictEqual(expr.name, 'COUNT');
  assert.strictEqual(expr.args.distinct, 'DISTINCT');
  assert.strictEqual(expr.args.expr.type, 'expr_list');
  assert.strictEqual(expr.args.expr.value.length, 2);
});

test('GROUP_CONCAT(a, b) keeps its comma list', () => {
  const expr = parser.astify('SELECT GROUP_CONCAT(a, b) FROM t').columns[0].expr;
  assert.strictEqual(expr.name, 'GROUP_CONCAT');
  assert.strictEqual(expr.args.expr.type, 'expr_list');
  assert.strictEqual(expr.args.expr.value.length, 2);
});

test('CREATE TABLE table options carry keyword, symbol and value', () => {
  const checksum = parser.astify('CREATE TABLE t (a INT) checksum 1');
  assert.deepStrictEqual(checksum.table_options, [{ keyword: 'checksum', symbol: null, value: '1' }]);

  const hex = parser.astify('CREATE TABLE t (a INT) CheckSum=0x1');
  assert.strictEqual(hex.table_options[0].keyword, 'checksum');
  assert.strictEqual(hex.table_options[0].value, '0x1');
  assert.strictEqual(hex.table_options[0].symbol, '=');

  const delay = parser.astify('CREATE TABLE t (a INT) delay_key_write=3');
  assert.strictEqual(delay.table_options[0].keyword, 'delay_key_write');
  assert.strictEqual(delay.table_options[0].value, '3');
});

test('ALTER TABLE ENGINE, CHARSET, COLLATE gives three entries in order', () => {
  const ast = parser.astify('ALTER TABLE t ENGINE InnoDB, CHARSET=utf8mb4 COLLATE utf8mb4_bin');
  assert.strictEqual(ast.expr.length, 3);
  assert.deepStrictEqual(ast.expr.map((e: { keyword: string }) => e.keyword), ['engine', 'charset', 'collate']);
  assert.strictEqual(ast.expr[0].engine, 'INNODB');
  assert.strictEqual(ast.expr[1].symbol, '=');
  assert.strictEqual(ast.expr[1].charset.value, 'utf8mb4');
  assert.strictEqual(ast.expr[2].collate.value, 'utf8mb4_bin');
});

test('a > ALL (SELECT 1) has a function ALL with one subquery argument', () => {
  const where = parser.astify('SELECT 1 FROM t WHERE a > ALL (SELECT 1)').where;
  assert.strictEqual(where.type, 'binary_expr');
  assert.strictEqual(where.operator, '>');
  assert.strictEqual(where.right.type, 'function');
  assert.strictEqual(where.right.name.name[0].value, 'ALL');
  assert.strictEqual(where.right.args.value.length, 1);
  assert.strictEqual(where.right.args.value[0].ast.type, 'select');
});

test('the new forms survive sqlify and re-astify with the same AST', () => {
  for (const sql of [
    'SELECT COUNT(ALL a) FROM t',
    'SELECT COUNT(DISTINCT a, b) FROM t',
    'SELECT 1 FROM t WHERE a > ALL (SELECT 1)',
    'SELECT 1 FROM t WHERE a <> SOME (SELECT 1)',
    'SELECT 1 FROM t WHERE a > ANY (SELECT 1 UNION SELECT 2)',
    'ALTER TABLE t ENGINE InnoDB, CHARSET=utf8mb4 COLLATE utf8mb4_bin',
    'ALTER TABLE t checksum=1',
    'ALTER TABLE t DELAY_KEY_WRITE=1',
    'CREATE TABLE t2 (a INT) checksum=1',
    'CREATE TABLE t3 (a INT) CheckSum=0',
    'CREATE TABLE t4 (a INT) delay_key_write=1',
    'CREATE TABLE t5 (a INT) checksum 1',
    'CREATE TABLE t6 (a INT) checksum=2',
    'CREATE TABLE t7 (a INT) delay_key_write=3',
    'CREATE TABLE t8 (a INT) checksum=1.5',
    'CREATE TABLE t9 (a INT) checksum=0x1',
    'CREATE TABLE t10 (a INT) checksum=1e2',
    "CREATE TABLE t11 (a INT) checksum=X'01'",
  ]) {
    roundTrip(sql);
  }
});

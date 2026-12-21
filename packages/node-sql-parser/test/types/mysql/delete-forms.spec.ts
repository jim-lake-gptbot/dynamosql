import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Parser } from './parser-loader.mjs';
import { isDelete } from './types.guard.ts';

// Each DELETE form has one shape in the union: DeleteSingleTable, DeleteTargets or DeleteFromTargets.
// These checks pin the value of table, from and using for each form, so a shape change fails here.

const parser = new Parser();
const opts = { database: 'MySQL' };

function deleteOf(sql: string) {
  const ast = parser.astify(sql, opts);
  assert.ok(isDelete(ast), sql);
  return ast;
}

test('DELETE FROM t: table holds t with addition true, from holds t, using is null', () => {
  const ast = deleteOf('DELETE FROM a');
  assert.deepStrictEqual(ast.table, [{ db: null, table: 'a', as: null, addition: true }]);
  assert.deepStrictEqual(ast.from, [{ db: null, table: 'a', as: null }]);
  assert.strictEqual(ast.using, null);
});

test('DELETE a FROM a: table is the target list without addition, using is null', () => {
  const ast = deleteOf('DELETE a FROM a');
  assert.deepStrictEqual(ast.table, [{ db: null, table: 'a', as: null }]);
  assert.deepStrictEqual(ast.from, [{ db: null, table: 'a', as: null }]);
  assert.strictEqual(ast.using, null);
});

test('DELETE a, b FROM a JOIN b: table lists both targets and from keeps the join', () => {
  const ast = deleteOf('DELETE a, b FROM a JOIN b ON a.id=b.id');
  assert.deepStrictEqual(ast.table, [
    { db: null, table: 'a', as: null },
    { db: null, table: 'b', as: null },
  ]);
  assert.equal(ast.from.length, 2);
  assert.equal(ast.from[1].join, 'INNER JOIN');
  assert.strictEqual(ast.using, null);
});

test('DELETE FROM a USING a JOIN b: table is one target with addition true, using lists both tables', () => {
  const ast = deleteOf('DELETE FROM a USING a JOIN b ON a.id=b.id');
  assert.deepStrictEqual(ast.table, [{ db: null, table: 'a', as: null, addition: true }]);
  assert.deepStrictEqual(ast.from, [{ db: null, table: 'a', as: null }]);
  assert.ok(Array.isArray(ast.using));
  assert.deepStrictEqual(
    ast.using.map(entry => ('table' in entry ? entry.table : entry.type)),
    ['a', 'b'],
  );
});

test('DELETE FROM a, b USING a JOIN b: table is null and from holds the targets', () => {
  const ast = deleteOf('DELETE FROM a, b USING a JOIN b ON a.id=b.id');
  assert.strictEqual(ast.table, null);
  assert.deepStrictEqual(ast.from, [
    { db: null, table: 'a', as: null },
    { db: null, table: 'b', as: null },
  ]);
  assert.ok(Array.isArray(ast.using));
  assert.deepStrictEqual(
    ast.using.map(entry => ('table' in entry ? entry.table : entry.type)),
    ['a', 'b'],
  );
});

test('DELETE a FROM a USING b: table is the target list and using is set', () => {
  const ast = deleteOf('DELETE a FROM a USING b');
  assert.deepStrictEqual(ast.table, [{ db: null, table: 'a', as: null }]);
  assert.ok(Array.isArray(ast.using));
  assert.deepStrictEqual(
    ast.using.map(entry => ('table' in entry ? entry.table : entry.type)),
    ['b'],
  );
});

// The parser emits a bare group object for a parenthesized leftmost join in `from` or `using`,
// and a single parenthesized table as a BaseFrom with parentheses: true.
test('DELETE a, b FROM (a JOIN b ON ...): from is a LeftmostJoinGroup object, not an array', () => {
  const ast = deleteOf('DELETE a, b FROM (a JOIN b ON a.id=b.id)');
  assert.deepStrictEqual(ast.table, [
    { db: null, table: 'a', as: null },
    { db: null, table: 'b', as: null },
  ]);
  assert.ok(!Array.isArray(ast.from));
  assert.deepStrictEqual(ast.from.parentheses, { length: 1 });
  assert.deepStrictEqual(ast.from.joins, []);
  assert.equal(ast.from.expr.length, 2);
  assert.equal(ast.from.expr[1].join, 'INNER JOIN');
  assert.strictEqual(ast.using, null);
  assert.equal(parser.sqlify(ast, opts), 'DELETE `a`, `b` FROM (`a` INNER JOIN `b` ON `a`.`id` = `b`.`id`)');
});

test('DELETE FROM a USING (a): using is an array holding a BaseFrom with parentheses true', () => {
  const ast = deleteOf('DELETE FROM a USING (a)');
  assert.deepStrictEqual(ast.table, [{ db: null, table: 'a', as: null, addition: true }]);
  assert.deepStrictEqual(ast.using, [{ db: null, table: 'a', as: null, parentheses: true }]);
  assert.equal(parser.sqlify(ast, opts), 'DELETE FROM `a` USING (`a`)');
});

test('DELETE FROM a USING (a JOIN b ON ...): using is a LeftmostJoinGroup object', () => {
  const ast = deleteOf('DELETE FROM a USING (a JOIN b ON a.id=b.id)');
  assert.deepStrictEqual(ast.table, [{ db: null, table: 'a', as: null, addition: true }]);
  assert.ok(!Array.isArray(ast.using));
  assert.deepStrictEqual(ast.using.parentheses, { length: 1 });
  assert.equal(ast.using.expr[1].table, 'b');
  assert.equal(ast.using.expr[1].join, 'INNER JOIN');
});

test('DELETE FROM a, b USING (a JOIN b ON ...): table is null and using is a LeftmostJoinGroup object', () => {
  const ast = deleteOf('DELETE FROM a, b USING (a JOIN b ON a.id=b.id)');
  assert.strictEqual(ast.table, null);
  assert.deepStrictEqual(ast.from, [
    { db: null, table: 'a', as: null },
    { db: null, table: 'b', as: null },
  ]);
  assert.ok(!Array.isArray(ast.using));
  assert.deepStrictEqual(ast.using.parentheses, { length: 1 });
  assert.equal(ast.using.expr[1].table, 'b');
});

test('DELETE FROM a USING ((a JOIN b ON ...)): using group reports two nesting levels', () => {
  const ast = deleteOf('DELETE FROM a USING ((a JOIN b ON a.id=b.id))');
  assert.ok(!Array.isArray(ast.using));
  assert.deepStrictEqual(ast.using.parentheses, { length: 2 });
  assert.equal(ast.using.expr[1].table, 'b');
  assert.equal(
    parser.sqlify(ast, opts),
    'DELETE FROM `a` USING ((`a` INNER JOIN `b` ON `a`.`id` = `b`.`id`))',
  );
});

test('DELETE ... FROM dual is rejected with an error, not a crash', () => {
  assert.throws(() => parser.astify('DELETE FROM dual', opts), Error);
  assert.throws(() => parser.astify('DELETE a FROM dual', opts), Error);
});

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Parser } from './parser-loader.mjs';
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs';
import {
  isAST, isBaseFrom, isBinary, isDelete, isDeleteFromTargets, isDeleteSingleTable, isDeleteTargets,
  isJoin, isTableColumnAst,
} from './types.guard.ts';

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

test('DELETE zz_parser_chk.a.* FROM zz_parser_chk.a: qualified target keeps db and table', () => {
  const ast = deleteOf('DELETE zz_parser_chk.a.* FROM zz_parser_chk.a JOIN b ON a.id=b.id');
  assert.deepStrictEqual(ast.table, [{ db: 'zz_parser_chk', table: 'a', as: null }]);
});

test('DELETE a, b.*, c FROM a JOIN b JOIN c: three targets in table, using is null', () => {
  const ast = deleteOf('DELETE a, b.*, c FROM a JOIN b ON a.id=b.id JOIN c ON c.id=a.id');
  assert.deepStrictEqual(ast.table?.map(t => t.table), ['a', 'b', 'c']);
  assert.strictEqual(ast.using, null);
  assert.ok(isDeleteTargets(ast));
});

test('DELETE FROM a, b.*, c USING a JOIN b JOIN c: three from targets, table is null', () => {
  const ast = deleteOf('DELETE FROM a, b.*, c USING a JOIN b ON a.id=b.id JOIN c ON c.id=a.id');
  assert.strictEqual(ast.table, null);
  assert.deepStrictEqual(ast.from.map(t => t.table), ['a', 'b', 'c']);
  assert.ok(isDeleteFromTargets(ast));
});

test('DELETE `dual` FROM `dual`: quoted identifier is a plain target named dual', () => {
  const ast = deleteOf('DELETE `dual` FROM `dual`');
  assert.deepStrictEqual(ast.table, [{ db: null, table: 'dual', as: null }]);
});

test('DELETE a FROM a WHERE id IN (SELECT 1 FROM dual): where is an IN binary_expr', () => {
  const ast = deleteOf('DELETE a FROM a WHERE id IN (SELECT 1 FROM dual)');
  assert.ok(isBinary(ast.where));
  assert.strictEqual(ast.where.operator, 'IN');
});

// A syntax rejection must not be a TypeError from iterating a parenthesized target.
const invalid = [
  'DELETE HIGH_PRIORITY FROM a',
  'DELETE DELAYED FROM a',
  'DELETE dual FROM a',
  'DELETE a AS x FROM a',
  'DELETE FROM a, b',
  'DELETE a FROM a, dual',
  'DELETE FROM a.*',
  'DELETE (a) FROM a',
  'DELETE FROM a x USING a x',
  'DELETE a FROM a ORDER BY id',
  'DELETE FROM dual',
  'DELETE a FROM dual',
  'DELETE FROM a USING dual',
  'DELETE FROM a USING a, dual',
  'DELETE FROM (SELECT 1) AS tmp',
  'DELETE (a,b) FROM a,b',
  'DELETE a FROM a USING b',
  'DELETE a FROM a JOIN b ON a.id=b.id ORDER BY a.id',
  'DELETE a FROM a JOIN b ON a.id=b.id LIMIT 1',
  'DELETE FROM a USING a JOIN b ON a.id=b.id ORDER BY a.id',
  'DELETE FROM a USING a LIMIT 1',
  'DELETE FROM a, b USING a,b LIMIT 1',
];

// A target suffix is optional. Allow sqlify to omit it, but preserve target identity,
// order, join conditions, and the distinction between the two multi-table forms.
const targets = [
  { sql: 'DELETE a.* FROM a JOIN b ON a.id=b.id', names: ['a'], using: false },
  { sql: 'DELETE FROM a.* USING a JOIN b ON a.id=b.id', names: ['a'], using: true },
  { sql: 'DELETE b.*, a FROM a JOIN b ON a.id=b.id', names: ['b', 'a'], using: false },
  { sql: 'DELETE FROM b.*, a.* USING a JOIN b ON a.id=b.id', names: ['b', 'a'], using: true },
  { sql: 'DELETE /*+ QB_NAME( d ) */ x.* FROM a AS x JOIN b ON x.id=b.id', names: ['x'], using: false },
];

for (const [build, reader] of [['release', parser], ['Peggy', new PeggyParser()]] as const) {
  for (const api of ['astify', 'parse'] as const) {
    const label = build + ' ' + api;

    function read(sql: string) {
      const result = reader[api](sql, opts);
      if (api === 'parse') assert.ok(isTableColumnAst(result), sql);
      const ast = api === 'parse' ? result.ast : result;
      assert.ok(isAST(ast) && isDelete(ast), sql);
      return ast;
    }

    for (const sql of invalid) {
      test(label + ' rejects ' + sql, () => {
        assert.throws(() => reader[api](sql, opts), { name: 'SyntaxError' }, sql);
      });
    }

    for (const { sql, names, using } of targets) {
      test(label + ' preserves targets through sqlify: ' + sql, () => {
        const original = read(sql);
        const before = structuredClone(original);
        const printed = reader.sqlify(original, opts);
        assert.deepStrictEqual(original, before);
        for (const ast of [original, read(printed)]) {
          const deleted = ast.table === null ? ast.from : ast.table;
          assert.deepStrictEqual(deleted.map(t => t.table), names);
          assert.equal(ast.using !== null, using);
          const refs = using ? ast.using : ast.from;
          assert.ok(Array.isArray(refs));
          assert.equal(refs.length, 2);
          assert.ok(isBaseFrom(refs[0]) && isJoin(refs[1]));
          assert.equal(refs[0].table, 'a');
          assert.equal(refs[1].table, 'b');
          assert.equal(refs[1].join, 'INNER JOIN');
          assert.ok(isBinary(refs[1].on));
          assert.equal(refs[1].on.operator, '=');
          if (names[0] === 'x') {
            assert.equal(refs[0].as, 'x');
            assert.deepStrictEqual(ast.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'd' }]);
          }
        }
      });
    }

    test(label + ' keeps single-table ORDER BY and LIMIT', () => {
      const ast = read('DELETE FROM a WHERE id > 0 ORDER BY id LIMIT 1');
      assert.equal(ast.orderby?.length, 1);
      assert.ok(ast.limit);
    });

    test(label + ' distinguishes JOIN USING from DELETE USING', () => {
      const ast = read('DELETE a FROM a JOIN b USING (id)');
      assert.equal(ast.using, null);
      assert.ok(Array.isArray(ast.from) && isJoin(ast.from[1]));
      assert.equal(ast.from[1].using?.[0].value, 'id');
    });
  }
}

// The three public guards must classify real output unambiguously.
for (const sql of [
  'DELETE FROM a',
  'DELETE a FROM a',
  'DELETE FROM a USING a JOIN b ON a.id=b.id',
  'DELETE FROM a, b USING a JOIN b ON a.id=b.id',
  'DELETE FROM a, b, c USING a JOIN b JOIN c',
  'DELETE a, b.*, c FROM a JOIN b ON a.id=b.id JOIN c ON c.id=a.id',
]) {
  test('exactly one DELETE variant accepts ' + sql, () => {
    const ast = deleteOf(sql);
    const matches = [isDeleteSingleTable, isDeleteTargets, isDeleteFromTargets].filter(guard => guard(ast));
    assert.equal(matches.length, 1, matches.map(guard => guard.name).join(', '));
  });
}

const mutations = [
  ['empty target list', 'DELETE a FROM a', { table: [] }],
  ['empty FROM', 'DELETE FROM a', { from: [] }],
  ['empty USING', 'DELETE FROM a USING a', { using: [] }],
  ['mixed forms', 'DELETE a FROM a', { using: [{ db: null, table: 'a', as: null }] }],
  ['false addition', 'DELETE FROM a', { table: [{ db: null, table: 'a', as: null, addition: false }] }],
  ['malformed second target', 'DELETE a, b FROM a, b', { table: [{ db: null, table: 'a', as: null }, 42] }],
  ['single USING target given two from entries', 'DELETE FROM a USING a', { from: [{ db: null, table: 'a', as: null }, { db: null, table: 'b', as: null }] }],
  ['corrupt third target', 'DELETE a, b, c FROM a, b, c', { table: [{ db: null, table: 'a', as: null }, { db: null, table: 'b', as: null }, 42] }],
  ['explicit targets with ORDER BY', 'DELETE a FROM a', { orderby: [] }],
  ['one target in from-targets shape', 'DELETE FROM a, b USING a, b', { from: [{ db: null, table: 'a', as: null }] }],
] as const;

for (const [label, sql, change] of mutations) {
  test('DELETE guards reject ' + label, () => {
    const result = parser.parse(sql, opts);
    assert.ok(isTableColumnAst(result) && isDelete(result.ast));
    const ast = { ...result.ast, ...change };
    assert.deepStrictEqual(
      [isDelete(ast), isAST(ast), isTableColumnAst({ ...result, ast })],
      [false, false, false],
    );
  });
}

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Parser } from './parser-loader.mjs';
import { Parser as Peggy } from '../../../bench-results/peggy-build/mysql.mjs';
import { cases, type DeleteCase } from './delete-cases.ts';
import {
  isAST, isBinary, isDelete, isDeleteFromTargets, isDeleteSingleTable, isDeleteTargets, isTableColumnAst,
} from './types.guard.ts';

const opts = { database: 'MySQL' };
const parsers = [['release', new Parser()], ['Peggy', new Peggy()]] as const;

function parameters(value: unknown): number {
  if (!value || typeof value !== 'object') return 0;
  if ('type' in value && value.type === 'origin' && 'value' in value && value.value === '?') return 1;
  return Object.values(value).reduce<number>((n, child) => n + parameters(child), 0);
}

function check(ast: unknown, c: DeleteCase) {
  assert.ok(isDelete(ast) && isAST(ast), 'invalid DELETE AST');
  assert.equal([isDeleteSingleTable, isDeleteTargets, isDeleteFromTargets].filter(g => g(ast)).length, 1);
  const targets = ast.table === null ? ast.from : ast.table;
  // The existing AST retains doubled backticks. Compare logical names and check quoting via sqlify.
  assert.deepEqual(targets.map(t => t.table.replaceAll('``', '`')), c.targets ?? ['a'], 'target names');
  if (c.form === 'using') assert.equal(ast.table === null, (c.targets?.length ?? 1) > 1);
  if (c.group === 'target order') {
    const refs = ast.using ?? ast.from;
    assert.ok(Array.isArray(refs));
    assert.deepEqual(refs.map(r => 'table' in r ? r.table : null), ['a', 'b', 'c']);
    const alias = c.targets?.find(n => n !== 'a' && n !== 'c');
    assert.equal(refs[1].as?.replaceAll('``', '`'), alias);
  }
  assert.equal(targets[0].db, c.db ?? null, 'target database');
  assert.equal(targets[0].as, c.alias ?? null, 'target alias');
  const form = ast.using !== null ? 'using' : isDeleteTargets(ast) ? 'explicit' : 'single';
  assert.equal(form, c.form ?? 'single', 'statement form');
  assert.deepEqual(ast.optimizer_hints, c.hints ?? (c.hint ? [{ name: 'QB_NAME', queryBlock: c.hint }] : undefined), 'hint');
  assert.equal(ast.with?.[0].name.value, c.cte, 'CTE');
  const modifiers = (c.modifiers ?? []).map(m => m.toLowerCase());
  assert.deepEqual(new Set(ast.priority), new Set(modifiers.filter(m => m !== 'ignore')), 'priority');
  assert.equal(ast.ignore, modifiers.includes('ignore') ? 'ignore' : null, 'IGNORE');
  assert.equal(ast.where !== null, c.where ?? false, 'WHERE presence');
  if (c.operator) {
    assert.ok(isBinary(ast.where), 'missing binary predicate');
    assert.equal(ast.where.operator, c.operator, 'predicate operator');
    if (c.subtract) {
      // Without whitespace, 1--2 is subtraction. Dropping the suffix changes the rows deleted.
      const eq = ast.where.left;
      assert.ok(isBinary(eq) && eq.operator === '=' && isBinary(eq.right));
      assert.equal(eq.right.operator, '-');
      const operand = eq.right.right;
      if (c.params) {
        assert.ok(operand.type === 'unary_expr' && operand.operator === '-');
        assert.ok(operand.expr.type === 'origin' && operand.expr.value === '?');
      } else {
        assert.ok(operand.type === 'number' && operand.value === -2);
      }
      assert.ok(isBinary(ast.where.right) && ast.where.right.operator === '>');
      assert.ok(ast.where.right.right.type === 'number' && ast.where.right.right.value === 7);
    }
  }
  if (c.params !== undefined) assert.equal(parameters(ast), c.params, 'parameter count');
  assert.equal(ast.orderby !== null, c.ordered ?? false, 'ORDER BY presence');
  assert.equal(ast.limit === null ? undefined : String(ast.limit.value[0].value), c.limit, 'row count');
  if (ast.limit) assert.equal(ast.limit.value.length, 1);
  if (c.partitions) {
    assert.ok(isDeleteSingleTable(ast));
    assert.deepEqual(ast.from[0].partition, c.partitions);
  }
}

function exercise(parser: InstanceType<typeof Parser>, api: 'parse' | 'astify', c: DeleteCase) {
  if (!c.valid) {
    assert.throws(() => parser[api](c.sql, opts), { name: 'SyntaxError' });
    return;
  }
  function read(sql: string) {
    const result = parser[api](sql, opts);
    if (api === 'parse') assert.ok(isTableColumnAst(result), 'invalid parse wrapper');
    const ast = api === 'parse' ? result.ast : result;
    if (c.sql.startsWith('EXPLAIN ')) {
      assert.ok(isAST(ast) && ast.type === 'explain', 'missing EXPLAIN');
      assert.ok(!Object.hasOwn(ast, 'optimizer_hints'), 'hint leaked to EXPLAIN');
      check(ast.expr, c);
    } else {
      check(ast, c);
    }
    return ast;
  }
  const original = read(c.sql);
  const before = structuredClone(original);
  const printed = parser.sqlify(original, opts);
  assert.deepEqual(original, before, 'sqlify mutated input');
  const again = read(printed);
  assert.equal(parser.sqlify(again, opts), printed, 'unstable SQL');
}

// Run the entire group on a red build. Show up to five failing inputs by default.
// Set DELETE_MATRIX_VERBOSE=1 to see every build/API failure in the selected group.
assert.equal(cases.length, 967, 'frozen DELETE matrix size');
assert.equal(cases.filter(c => c.valid).length, 531, 'server-accepted DELETE cases');
const groups = new Map<string, DeleteCase[]>();
for (const c of cases) {
  const rows = groups.get(c.group) ?? [];
  rows.push(c);
  groups.set(c.group, rows);
}

for (const [group, rows] of groups) {
  test('DELETE matrix / ' + group, () => {
    const failures: string[] = [];
    const failed = new Set<string>();
    for (const c of rows) {
      for (const [build, parser] of parsers) {
        for (const api of ['parse', 'astify'] as const) {
          try {
            exercise(parser, api, c);
          } catch (e) {
            const message = e instanceof Error ? e.message.split('\n')[0].slice(0, 120) : String(e);
            const detail = build + '/' + api + ' ' + JSON.stringify(c.sql) + ' — ' + message;
            if (!failed.has(c.sql) || process.env.DELETE_MATRIX_VERBOSE === '1') failures.push(detail);
            failed.add(c.sql);
          }
        }
      }
    }
    if (failed.size) {
      const examples = process.env.DELETE_MATRIX_VERBOSE === '1' ? failures : failures.slice(0, 5);
      assert.fail(failed.size + '/' + rows.length + ' distinct SQL cases failed\n' + examples.join('\n'));
    }
  });
}

// These combinations do not come from valid DELETE SQL. A single implicit target with
// USING is still multi-table syntax. Test every guard through the real result wrapper.
const single = parsers[0][1].parse('DELETE FROM a WHERE id > 0 ORDER BY id LIMIT 1', opts);
const using = parsers[0][1].parse('DELETE FROM a USING a JOIN b USING(id) WHERE a.id=7', opts);
const explicit = parsers[0][1].parse('DELETE a FROM a JOIN b USING(id) WHERE a.id=7', opts);
const target = { db: null, table: 'a', as: null };
const count = { type: 'number', value: 1 };

for (const [name, result, patch] of [
  ['ORDER BY with USING', using, { orderby: single.ast.orderby }],
  ['LIMIT with USING', using, { limit: single.ast.limit }],
  ['alias on USING target', using, { from: [{ ...target, as: 'x' }] }],
  ['partition on USING target', using, { from: [{ ...target, partition: ['p0'] }] }],
  ['index hint on single target', single, { from: [{ ...target, index_hints: [] }] }],
  ['parenthesized single target', single, { from: [{ ...target, parentheses: true }] }],
  ['empty LIMIT', single, { limit: { seperator: '', value: [] } }],
  ['two counts without a separator', single, { limit: { seperator: '', value: [count, count] } }],
  ['two-value LIMIT', single, { limit: { seperator: ',', value: [count, count] } }],
  ['OFFSET in DELETE', single, { limit: { seperator: 'offset', value: [count, count] } }],
  ['invalid priority', single, { priority: ['high_priority'] }],
  ['target with a join', explicit, { table: [{ ...target, join: 'INNER JOIN' }] }],
  ['target with a partition', explicit, { table: [{ ...target, partition: ['p0'] }] }],
  ['target with an alias', explicit, { table: [{ ...target, as: 'x' }] }],
  ['variable source', explicit, { from: [{ ...target, type: 'var', name: 'a', prefix: '@' }] }],
] as const) {
  test('DELETE guard / ' + name, () => {
    assert.ok(isTableColumnAst(result) && isDelete(result.ast));
    const ast = { ...result.ast, ...patch };
    assert.deepEqual([isDelete(ast), isAST(ast), isTableColumnAst({ ...result, ast })], [false, false, false]);
  });
}

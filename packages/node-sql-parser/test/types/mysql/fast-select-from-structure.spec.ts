import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from '../../../bench-results/peggy-build/mysql.mjs'

// Step 2g1 proofs for the SELECT FROM/join/group structure on the fast path: the table_ref_list
// mirror converts the ODBC-escape list positions, the nested-ON join operands, group aliases,
// single-item parens (parenthesized table_name vs one-item group), the count-matched group heads,
// mid-list groups and ODBC items, the join-comma flat nesting, the leading group with group join
// operands, LATERAL and VALUES derived sources, the alias-less and folded derived tables, and the
// parenthesized UNION chain that carries a locking clause on its last branch. Every node,
// tableList and columnList is pinned to the Peggy reference; rejections keep the same message and
// position, and the fast path never accepts what Peggy rejects.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

// Accept-vs-accept and throw-vs-throw with the same message and position, for both APIs.
function assertMatchesPeggy(sql: string): void {
  type Outcome = { value?: unknown, error?: unknown }
  const run = (fn: () => unknown): Outcome => {
    try { return { value: fn() } } catch (error) { return { error } }
  }
  for (const [cand, ref] of [
    [run(() => parser.astify(sql, opts)), run(() => peggy.astify(sql, opts))],
    [run(() => parser.parse(sql, opts)), run(() => peggy.parse(sql, opts))],
  ] as const) {
    if (cand.error !== undefined || ref.error !== undefined) {
      assert.deepStrictEqual(errorShape(cand.error), errorShape(ref.error), sql)
    } else {
      assert.deepStrictEqual(cand.value, ref.value, sql)
    }
  }
}

interface Pin {
  sql: string
  from: unknown
  tl: string[]
  cl: string[]
}

// Ground truth dumped from the Peggy build (bench-results/step2g1 spec literals pass).
const PINS: Pin[] = [
  {
    sql: 'SELECT * FROM c, { OJ a LEFT OUTER JOIN b ON a.id = b.id }',
    from: [{ db: null, table: 'c', as: null }, {
      expr: [
        { db: null, table: 'a', as: null },
        {
          db: null,
          table: 'b',
          as: null,
          join: 'LEFT JOIN',
          on: {
            type: 'binary_expr',
            operator: '=',
            left: { type: 'column_ref', table: 'a', column: 'id', collate: null },
            right: { type: 'column_ref', table: 'b', column: 'id', collate: null },
          },
        },
      ],
      odbc_outer_join: true,
    }],
    tl: ['select::null::c', 'select::null::a', 'select::null::b'],
    cl: ['select::null::(.*)', 'select::a::id', 'select::b::id'],
  },
  {
    sql: 'SELECT * FROM { OJ a LEFT OUTER JOIN { OJ b LEFT OUTER JOIN c ON b.id = c.id } ON a.id = b.id }',
    from: [{
      expr: [
        { db: null, table: 'a', as: null },
        {
          expr: [
            { db: null, table: 'b', as: null },
            {
              db: null,
              table: 'c',
              as: null,
              join: 'LEFT JOIN',
              on: {
                type: 'binary_expr',
                operator: '=',
                left: { type: 'column_ref', table: 'b', column: 'id', collate: null },
                right: { type: 'column_ref', table: 'c', column: 'id', collate: null },
              },
            },
          ],
          odbc_outer_join: true,
          join: 'LEFT JOIN',
          on: {
            type: 'binary_expr',
            operator: '=',
            left: { type: 'column_ref', table: 'a', column: 'id', collate: null },
            right: { type: 'column_ref', table: 'b', column: 'id', collate: null },
          },
        },
      ],
      odbc_outer_join: true,
    }],
    tl: ['select::null::a', 'select::null::b', 'select::null::c'],
    cl: ['select::null::(.*)', 'select::b::id', 'select::c::id', 'select::a::id'],
  },
  {
    sql: 'SELECT * FROM a JOIN b JOIN c ON b.id = c.aid ON a.id = b.aid',
    from: [
      { db: null, table: 'a', as: null },
      {
        expr: [
          { db: null, table: 'b', as: null },
          {
            db: null,
            table: 'c',
            as: null,
            join: 'INNER JOIN',
            on: {
              type: 'binary_expr',
              operator: '=',
              left: { type: 'column_ref', table: 'b', column: 'id', collate: null },
              right: { type: 'column_ref', table: 'c', column: 'aid', collate: null },
            },
          },
        ],
        parentheses: { length: 1 },
        joins: [],
        join: 'INNER JOIN',
        on: {
          type: 'binary_expr',
          operator: '=',
          left: { type: 'column_ref', table: 'a', column: 'id', collate: null },
          right: { type: 'column_ref', table: 'b', column: 'aid', collate: null },
        },
      },
    ],
    tl: ['select::null::a', 'select::null::b', 'select::null::c'],
    cl: ['select::null::(.*)', 'select::b::id', 'select::c::aid', 'select::a::id', 'select::b::aid'],
  },
  {
    sql: 'SELECT * FROM a JOIN b JOIN c ON b.id = c.aid JOIN d ON c.id = d.cid ON a.id = b.aid',
    from: [
      { db: null, table: 'a', as: null },
      {
        expr: [
          { db: null, table: 'b', as: null },
          {
            db: null,
            table: 'c',
            as: null,
            join: 'INNER JOIN',
            on: {
              type: 'binary_expr',
              operator: '=',
              left: { type: 'column_ref', table: 'b', column: 'id', collate: null },
              right: { type: 'column_ref', table: 'c', column: 'aid', collate: null },
            },
          },
          {
            db: null,
            table: 'd',
            as: null,
            join: 'INNER JOIN',
            on: {
              type: 'binary_expr',
              operator: '=',
              left: { type: 'column_ref', table: 'c', column: 'id', collate: null },
              right: { type: 'column_ref', table: 'd', column: 'cid', collate: null },
            },
          },
        ],
        parentheses: { length: 1 },
        joins: [],
        join: 'INNER JOIN',
        on: {
          type: 'binary_expr',
          operator: '=',
          left: { type: 'column_ref', table: 'a', column: 'id', collate: null },
          right: { type: 'column_ref', table: 'b', column: 'aid', collate: null },
        },
      },
    ],
    tl: ['select::null::a', 'select::null::b', 'select::null::c', 'select::null::d'],
    cl: ['select::null::(.*)', 'select::b::id', 'select::c::aid', 'select::c::id', 'select::d::cid', 'select::a::id', 'select::b::aid'],
  },
  {
    sql: 'SELECT * FROM t JOIN t t2, t t3',
    from: [
      { db: null, table: 't', as: null },
      { db: null, table: 't', as: 't2', join: 'INNER JOIN', on: null },
      { db: null, table: 't', as: 't3' },
    ],
    tl: ['select::null::t'],
    cl: ['select::null::(.*)'],
  },
  {
    sql: 'SELECT * FROM ta CROSS JOIN (tb JOIN tc USING (id)), td',
    from: [
      { db: null, table: 'ta', as: null },
      {
        expr: [
          { db: null, table: 'tb', as: null },
          { db: null, table: 'tc', as: null, join: 'INNER JOIN', using: [{ type: 'default', value: 'id' }] },
        ],
        parentheses: { length: 1 },
        joins: [],
        join: 'CROSS JOIN',
        on: null,
      },
      { db: null, table: 'td', as: null },
    ],
    tl: ['select::null::ta', 'select::null::tb', 'select::null::tc', 'select::null::td'],
    cl: ['select::null::(.*)'],
  },
  {
    sql: 'SELECT * FROM { OJ a AS x LEFT OUTER JOIN b AS y ON x.id = y.id }',
    from: [{
      expr: [
        { db: null, table: 'a', as: 'x' },
        {
          db: null,
          table: 'b',
          as: 'y',
          join: 'LEFT JOIN',
          on: {
            type: 'binary_expr',
            operator: '=',
            left: { type: 'column_ref', table: 'x', column: 'id', collate: null },
            right: { type: 'column_ref', table: 'y', column: 'id', collate: null },
          },
        },
      ],
      odbc_outer_join: true,
    }],
    tl: ['select::null::a', 'select::null::b'],
    cl: ['select::null::(.*)', 'select::x::id', 'select::y::id'],
  },
  {
    sql: 'SELECT * FROM ta CROSS JOIN (tb JOIN tc USING (id)) CROSS JOIN (td JOIN ta AS t2 USING (id))',
    from: [
      { db: null, table: 'ta', as: null },
      {
        expr: [
          { db: null, table: 'tb', as: null },
          { db: null, table: 'tc', as: null, join: 'INNER JOIN', using: [{ type: 'default', value: 'id' }] },
        ],
        parentheses: { length: 1 },
        joins: [],
        join: 'CROSS JOIN',
        on: null,
      },
      {
        expr: [
          { db: null, table: 'td', as: null },
          { db: null, table: 'ta', as: 't2', join: 'INNER JOIN', using: [{ type: 'default', value: 'id' }] },
        ],
        parentheses: { length: 1 },
        joins: [],
        join: 'CROSS JOIN',
        on: null,
      },
    ],
    tl: ['select::null::ta', 'select::null::tb', 'select::null::tc', 'select::null::td'],
    cl: ['select::null::(.*)'],
  },
  {
    sql: 'SELECT * FROM (a)',
    from: [{ db: null, table: 'a', as: null, parentheses: true }],
    tl: ['select::null::a'],
    cl: ['select::null::(.*)'],
  },
  {
    sql: 'SELECT * FROM a JOIN (b) ON a.id = b.id',
    from: [
      { db: null, table: 'a', as: null },
      {
        db: null,
        table: 'b',
        as: null,
        parentheses: true,
        join: 'INNER JOIN',
        on: {
          type: 'binary_expr',
          operator: '=',
          left: { type: 'column_ref', table: 'a', column: 'id', collate: null },
          right: { type: 'column_ref', table: 'b', column: 'id', collate: null },
        },
      },
    ],
    tl: ['select::null::a', 'select::null::b'],
    cl: ['select::null::(.*)', 'select::a::id', 'select::b::id'],
  },
  {
    sql: 'SELECT * FROM (users PARTITION (p0))',
    from: {
      expr: [{ db: null, table: 'users', as: null, partition: ['p0'] }],
      parentheses: { length: 1 },
      joins: [],
    },
    tl: ['select::null::users'],
    cl: ['select::null::(.*)'],
  },
  {
    sql: 'SELECT * FROM ((a JOIN b ON a.id = b.id) JOIN c ON c.id = b.id) JOIN d ON d.id = c.id',
    from: {
      expr: [
        {
          expr: [
            { db: null, table: 'a', as: null },
            {
              db: null,
              table: 'b',
              as: null,
              join: 'INNER JOIN',
              on: {
                type: 'binary_expr',
                operator: '=',
                left: { type: 'column_ref', table: 'a', column: 'id', collate: null },
                right: { type: 'column_ref', table: 'b', column: 'id', collate: null },
              },
            },
          ],
          parentheses: { length: 1 },
          joins: [],
        },
        {
          db: null,
          table: 'c',
          as: null,
          join: 'INNER JOIN',
          on: {
            type: 'binary_expr',
            operator: '=',
            left: { type: 'column_ref', table: 'c', column: 'id', collate: null },
            right: { type: 'column_ref', table: 'b', column: 'id', collate: null },
          },
        },
      ],
      parentheses: { length: 1 },
      joins: [
        {
          db: null,
          table: 'd',
          as: null,
          join: 'INNER JOIN',
          on: {
            type: 'binary_expr',
            operator: '=',
            left: { type: 'column_ref', table: 'd', column: 'id', collate: null },
            right: { type: 'column_ref', table: 'c', column: 'id', collate: null },
          },
        },
      ],
    },
    tl: ['select::null::a', 'select::null::b', 'select::null::c', 'select::null::d'],
    cl: ['select::null::(.*)', 'select::a::id', 'select::b::id', 'select::c::id', 'select::d::id'],
  },
  {
    sql: 'SELECT * FROM ((users, orders))',
    from: {
      expr: [{ db: null, table: 'users', as: null }, { db: null, table: 'orders', as: null }],
      parentheses: { length: 2 },
      joins: [],
    },
    tl: ['select::null::users', 'select::null::orders'],
    cl: ['select::null::(.*)'],
  },
  {
    sql: 'SELECT * FROM a, (b JOIN c ON b.k = c.k), d',
    from: [
      { db: null, table: 'a', as: null },
      {
        expr: [
          { db: null, table: 'b', as: null },
          {
            db: null,
            table: 'c',
            as: null,
            join: 'INNER JOIN',
            on: {
              type: 'binary_expr',
              operator: '=',
              left: { type: 'column_ref', table: 'b', column: 'k', collate: null },
              right: { type: 'column_ref', table: 'c', column: 'k', collate: null },
            },
          },
        ],
        parentheses: { length: 1 },
        joins: [],
      },
      { db: null, table: 'd', as: null },
    ],
    tl: ['select::null::a', 'select::null::b', 'select::null::c', 'select::null::d'],
    cl: ['select::null::(.*)', 'select::b::k', 'select::c::k'],
  },
  {
    sql: 'SELECT * FROM a LEFT JOIN b JOIN c ON b.id = c.aid ON a.id = b.aid',
    from: [
      { db: null, table: 'a', as: null },
      {
        expr: [
          { db: null, table: 'b', as: null },
          {
            db: null,
            table: 'c',
            as: null,
            join: 'INNER JOIN',
            on: {
              type: 'binary_expr',
              operator: '=',
              left: { type: 'column_ref', table: 'b', column: 'id', collate: null },
              right: { type: 'column_ref', table: 'c', column: 'aid', collate: null },
            },
          },
        ],
        parentheses: { length: 1 },
        joins: [],
        join: 'LEFT JOIN',
        on: {
          type: 'binary_expr',
          operator: '=',
          left: { type: 'column_ref', table: 'a', column: 'id', collate: null },
          right: { type: 'column_ref', table: 'b', column: 'aid', collate: null },
        },
      },
    ],
    tl: ['select::null::a', 'select::null::b', 'select::null::c'],
    cl: ['select::null::(.*)', 'select::b::id', 'select::c::aid', 'select::a::id', 'select::b::aid'],
  },
  {
    sql: 'SELECT * FROM a RIGHT JOIN b INNER JOIN c ON b.id = c.aid ON a.id = b.aid',
    from: [
      { db: null, table: 'a', as: null },
      {
        expr: [
          { db: null, table: 'b', as: null },
          {
            db: null,
            table: 'c',
            as: null,
            join: 'INNER JOIN',
            on: {
              type: 'binary_expr',
              operator: '=',
              left: { type: 'column_ref', table: 'b', column: 'id', collate: null },
              right: { type: 'column_ref', table: 'c', column: 'aid', collate: null },
            },
          },
        ],
        parentheses: { length: 1 },
        joins: [],
        join: 'RIGHT JOIN',
        on: {
          type: 'binary_expr',
          operator: '=',
          left: { type: 'column_ref', table: 'a', column: 'id', collate: null },
          right: { type: 'column_ref', table: 'b', column: 'aid', collate: null },
        },
      },
    ],
    tl: ['select::null::a', 'select::null::b', 'select::null::c'],
    cl: ['select::null::(.*)', 'select::b::id', 'select::c::aid', 'select::a::id', 'select::b::aid'],
  },
  {
    sql: 'SELECT * FROM { OJ a STRAIGHT_JOIN b ON a.id = b.id }',
    from: [{
      expr: [
        { db: null, table: 'a', as: null },
        {
          db: null,
          table: 'b',
          as: null,
          join: 'STRAIGHT_JOIN',
          on: {
            type: 'binary_expr',
            operator: '=',
            left: { type: 'column_ref', table: 'a', column: 'id', collate: null },
            right: { type: 'column_ref', table: 'b', column: 'id', collate: null },
          },
        },
      ],
      odbc_outer_join: true,
    }],
    tl: ['select::null::a', 'select::null::b'],
    cl: ['select::null::(.*)', 'select::a::id', 'select::b::id'],
  },
  {
    sql: 'SELECT * FROM { OJ a NATURAL JOIN b }',
    from: [{
      expr: [
        { db: null, table: 'a', as: null },
        { db: null, table: 'b', as: null, join: 'NATURAL JOIN' },
      ],
      odbc_outer_join: true,
    }],
    tl: ['select::null::a', 'select::null::b'],
    cl: ['select::null::(.*)'],
  },
  {
    sql: 'SELECT * FROM { OJ a LEFT OUTER JOIN b ON a.id = b.id }, c',
    from: [
      {
        expr: [
          { db: null, table: 'a', as: null },
          {
            db: null,
            table: 'b',
            as: null,
            join: 'LEFT JOIN',
            on: {
              type: 'binary_expr',
              operator: '=',
              left: { type: 'column_ref', table: 'a', column: 'id', collate: null },
              right: { type: 'column_ref', table: 'b', column: 'id', collate: null },
            },
          },
        ],
        odbc_outer_join: true,
      },
      { db: null, table: 'c', as: null },
    ],
    tl: ['select::null::a', 'select::null::b', 'select::null::c'],
    cl: ['select::null::(.*)', 'select::a::id', 'select::b::id'],
  },
  {
    sql: 'SELECT * FROM users u, LATERAL (SELECT 1) AS d(x)',
    from: [
      { db: null, table: 'users', as: 'u' },
      {
        expr: {
          ast: {
            with: null,
            type: 'select',
            options: null,
            distinct: null,
            columns: [{ expr: { type: 'number', value: 1 }, as: null }],
            into: { position: null },
            from: null,
            where: null,
            groupby: null,
            having: null,
            orderby: null,
            limit: null,
            locking_read: null,
            window: null,
            collate: null,
          },
          parentheses: true,
        },
        as: 'd',
        prefix: 'LATERAL',
        column_aliases: ['x'],
      },
    ],
    tl: ['select::null::users'],
    cl: ['select::null::(.*)'],
  },
]

function parseResult(sql: string): { ast: Record<string, unknown>, tableList: string[], columnList: string[] } {
  return parser.parse(sql, opts) as unknown as { ast: Record<string, unknown>, tableList: string[], columnList: string[] }
}

test('every 2g1 pinned FROM shape matches Peggy node-for-node and list-for-list', () => {
  for (const pin of PINS) {
    const r = parseResult(pin.sql)
    assert.deepStrictEqual(r.ast.from, pin.from, pin.sql)
    assert.deepStrictEqual(r.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(r.columnList, pin.cl, pin.sql)
    assertMatchesPeggy(pin.sql)
  }
})

test('the ODBC escape reads as a later FROM item, a join operand, and a nested ref', () => {
  for (const sql of [
    'SELECT * FROM { OJ a LEFT OUTER JOIN b ON a.id = b.id }',
    'SELECT * FROM c, { OJ a LEFT OUTER JOIN b ON a.id = b.id }',
    'SELECT * FROM { OJ a LEFT OUTER JOIN b ON a.id = b.id } JOIN { OJ c LEFT JOIN b b2 ON c.id = b2.id } ON c.id = a.id',
    'SELECT * FROM { OJ { OJ a LEFT OUTER JOIN b ON a.id = b.id } LEFT OUTER JOIN c ON c.id = a.id }',
    'SELECT * FROM { OJ a LEFT OUTER JOIN { OJ b LEFT OUTER JOIN c ON b.id = c.id } ON a.id = b.id }',
    'SELECT * FROM a JOIN { OJ b LEFT JOIN c ON x = 1 } ON y = 1',
    'SELECT id FROM { OJ a LEFT OUTER JOIN b ON a.id = b.id } WHERE id > 1',
  ]) assertMatchesPeggy(sql)
})

test('ODBC inner joins take STRAIGHT_JOIN and NATURAL, LEFT and RIGHT still need ON', () => {
  for (const sql of [
    'SELECT * FROM { OJ a STRAIGHT_JOIN b ON a.id = b.id }',
    'SELECT * FROM { OJ a NATURAL JOIN b }',
    'SELECT * FROM { OJ a NATURAL LEFT JOIN b }',
  ]) assertMatchesPeggy(sql)
  // LEFT/RIGHT without ON throw in both builds.
  assertMatchesPeggy('SELECT * FROM { OJ a LEFT JOIN b }')
  assertMatchesPeggy('SELECT * FROM { OJ a RIGHT JOIN b ON x = 1 USING (id) }')
})

test('aliases on items inside parenthesized groups and ODBC refs rewrite qualifiers', () => {
  for (const sql of [
    'SELECT * FROM { OJ a AS x LEFT OUTER JOIN b AS y ON x.id = y.id }',
    'SELECT * FROM { OJ a x LEFT OUTER JOIN b y ON x.id = y.id }',
    'SELECT * FROM (a AS q JOIN b AS r ON q.i = r.i) WHERE q.j = r.j',
    'SELECT * FROM ta CROSS JOIN (tb JOIN tc USING (id)) CROSS JOIN (td JOIN ta AS t2 USING (id))',
    'SELECT * FROM (a AS x JOIN b AS y ON x.id = y.id) JOIN c ON x.id = c.id',
  ]) assertMatchesPeggy(sql)
  // A name registered to two tables (interleaved refresh) declines.
  assertMatchesPeggy('SELECT * FROM (a AS x JOIN b ON x.k = b.k) JOIN x ON x.i = b.i')
})

test('a one-item paren is a parenthesized table_name, or a one-item group when it cannot be', () => {
  const plain = parseResult('SELECT * FROM (a)')
  assert.deepStrictEqual(plain.ast.from, [{ db: null, table: 'a', as: null, parentheses: true }])
  const aliased = parseResult('SELECT * FROM (a AS x)')
  assert.deepStrictEqual(aliased.ast.from, [{ db: null, table: 'a', as: 'x', parentheses: true }])
  const grouped = parseResult('SELECT * FROM (users PARTITION (p0))')
  assert.deepStrictEqual(grouped.ast.from, {
    expr: [{ db: null, table: 'users', as: null, partition: ['p0'] }],
    parentheses: { length: 1 },
    joins: [],
  })
  const double = parseResult('SELECT * FROM ((a))')
  assert.deepStrictEqual(double.ast.from, { expr: [{ db: null, table: 'a', as: null }], parentheses: { length: 2 }, joins: [] })
  for (const sql of [
    'SELECT * FROM (a)',
    'SELECT * FROM (a AS x)',
    'SELECT * FROM a JOIN (b) ON a.id = b.id',
    'SELECT * FROM (users PARTITION (p0))',
    'SELECT * FROM (a) JOIN b ON a.id = b.id',
    'SELECT * FROM a, (b)',
    'SELECT * FROM ((a))',
    'SELECT * FROM a JOIN (b) JOIN c ON b.id = c.id ON a.id = b.id',
  ]) assertMatchesPeggy(sql)
})

test('count-matched and nested group heads route non-SELECT parens as groups', () => {
  for (const sql of [
    'SELECT * FROM ((a JOIN b ON a.id = b.id) JOIN c ON c.id = b.id) JOIN d ON d.id = c.id',
    'SELECT * FROM ((users, orders))',
    'SELECT * FROM (a, (b, c))',
    'SELECT * FROM a, ((b JOIN c ON b.k = c.k) JOIN d ON d.k = c.k)',
    'SELECT * FROM (((a)))',
  ]) assertMatchesPeggy(sql)
})

test('a comma after a join or a group keeps the flat list (grammar nesting matches)', () => {
  for (const sql of [
    'SELECT * FROM t JOIN t t2, t t3',
    'SELECT * FROM a JOIN b, c',
    'SELECT * FROM ta CROSS JOIN (tb JOIN tc USING (id)), td',
    'SELECT * FROM a JOIN b USING (id), c',
    'SELECT * FROM (a JOIN b ON x = 1) JOIN c ON y = 1, d',
    'SELECT * FROM a JOIN b JOIN c ON x = 1, d',
  ]) assertMatchesPeggy(sql)
  // A comma table followed by ON is rejected in both builds.
  assertMatchesPeggy('SELECT * FROM a JOIN b, c ON x = 1')
})

test('derived items mid-list, alias-less, folded and LATERAL sources match Peggy', () => {
  for (const sql of [
    'SELECT * FROM a, (b JOIN c ON b.k = c.k), d',
    'SELECT * FROM a JOIN LATERAL (SELECT 1 AS x) l ON TRUE JOIN b ON b.id = l.x',
    'SELECT * FROM (SELECT id FROM users)',
    'SELECT * FROM ((SELECT id FROM users))',
    'SELECT * FROM (((SELECT id FROM users)))',
    'SELECT * FROM ((SELECT a UNION SELECT b))',
    'SELECT id FROM (SELECT id FROM users) d JOIN orders o ON d.id = o.uid WHERE o.x = d.y',
    'SELECT * FROM (VALUES ROW(1, 2), ROW(3, 4)) AS t',
    'SELECT * FROM (VALUES (1, 2)) AS t',
    'SELECT * FROM (VALUES ROW(1)) AS t WHERE x = 1',
    'SELECT * FROM LATERAL (SELECT * FROM orders WHERE user_id = 1) AS o',
    'SELECT * FROM users u, LATERAL (SELECT 1) AS d(x)',
    'SELECT * FROM LATERAL (SELECT 1) AS d',
    'SELECT * FROM a JOIN (VALUES ROW(1)) v ON 1',
  ]) assertMatchesPeggy(sql)
  // Values rows without a value, and folded mixed paren shapes, decline in both builds.
  assertMatchesPeggy('SELECT * FROM (VALUES ROW()) AS t')
  assertMatchesPeggy('SELECT * FROM ((SELECT a) UNION (SELECT b))')
})

test('a parsed group is a legal left operand of a following join', () => {
  for (const sql of [
    'SELECT * FROM (a JOIN b ON a.id = b.id) JOIN (c JOIN d ON c.k = d.k) ON c.k = a.id',
    'SELECT * FROM (a JOIN b ON a.id = b.id) LEFT JOIN (c JOIN d ON c.k = d.k) ON c.k = a.id',
    'SELECT * FROM (a JOIN b ON x = 1) JOIN (c) ON y = 1',
  ]) assertMatchesPeggy(sql)
})

test('multi-ON nesting builds the right operand as the group carrying it', () => {
  for (const sql of [
    'SELECT * FROM a JOIN b JOIN c ON b.id = c.aid ON a.id = b.aid',
    'SELECT * FROM a LEFT JOIN b JOIN c ON b.id = c.aid ON a.id = b.aid',
    'SELECT * FROM a RIGHT JOIN b INNER JOIN c ON b.id = c.aid ON a.id = b.aid',
    'SELECT * FROM a JOIN b LEFT JOIN c ON b.id = c.aid ON a.id = b.aid',
    'SELECT * FROM a JOIN b JOIN c ON b.id = c.aid JOIN d ON c.id = d.cid ON a.id = b.aid',
    'SELECT * FROM ta JOIN (tb JOIN tc USING (id)) JOIN td ON td.id = tb.id ON ta.id = td.id',
    'SELECT * FROM ta CROSS JOIN (tb JOIN tc USING (id)) JOIN td ON td.id = tb.id ON ta.id = td.id',
  ]) assertMatchesPeggy(sql)
  // A third ON, and LEFT without ON, stay errors.
  assertMatchesPeggy('SELECT * FROM a JOIN b JOIN c ON x = 1 ON y = 1 ON z = 1')
  assertMatchesPeggy('SELECT * FROM a LEFT JOIN b')
})

test('ODBC after a comma and the paren-union chain with a locking branch', () => {
  for (const sql of [
    'SELECT * FROM { OJ a LEFT OUTER JOIN b ON a.id = b.id }, c',
    'SELECT * FROM { OJ a LEFT OUTER JOIN b ON a.id = b.id }, { OJ c LEFT JOIN b b2 ON c.id = b2.id }',
    'SELECT * FROM c, { OJ a LEFT OUTER JOIN b ON a.id = b.id }',
    '(SELECT id FROM t UNION SELECT id FROM u FOR UPDATE) UNION SELECT 1',
  ]) assertMatchesPeggy(sql)
  const chain = parseResult('(SELECT id FROM t UNION SELECT id FROM u FOR UPDATE) UNION SELECT 1')
  const top = chain.ast as Record<string, unknown>
  assert.equal(top._open_parens, 1)
  assert.equal(top.set_op, 'union')
  const second = top._next as Record<string, unknown>
  assert.equal(second.locking_read, 'FOR UPDATE')
  assert.equal(second._close_parens, 1)
  assert.equal(second.set_op, 'union')
  assert.deepStrictEqual(chain.tableList, ['select::null::t', 'select::null::u'])
  assert.deepStrictEqual(chain.columnList, ['select::null::id'])
})

// Every step 2g1 converted form parses natively (no fallback) under the trap build.
const STEP2G1_SQL = [
  'SELECT * FROM c, { OJ a LEFT OUTER JOIN b ON a.id = b.id }',
  'SELECT * FROM { OJ a LEFT OUTER JOIN { OJ b LEFT OUTER JOIN c ON b.id = c.id } ON a.id = b.id }',
  'SELECT * FROM { OJ { OJ a LEFT OUTER JOIN b ON a.id = b.id } LEFT OUTER JOIN c ON c.id = a.id }',
  'SELECT * FROM a JOIN b JOIN c ON b.id = c.aid ON a.id = b.aid',
  'SELECT * FROM a JOIN b LEFT JOIN c ON b.id = c.aid ON a.id = b.aid',
  'SELECT * FROM a JOIN b JOIN c ON b.id = c.aid JOIN d ON c.id = d.cid ON a.id = b.aid',
  'SELECT * FROM ta JOIN (tb JOIN tc USING (id)) JOIN td ON td.id = tb.id ON ta.id = td.id',
  'SELECT * FROM ta CROSS JOIN (tb JOIN tc USING (id)) JOIN td ON td.id = tb.id ON ta.id = td.id',
  'SELECT * FROM t JOIN t t2, t t3',
  'SELECT * FROM a JOIN b, c',
  'SELECT * FROM ta CROSS JOIN (tb JOIN tc USING (id)), td',
  'SELECT * FROM { OJ a AS x LEFT OUTER JOIN b AS y ON x.id = y.id }',
  'SELECT * FROM { OJ a x LEFT OUTER JOIN b y ON x.id = y.id }',
  'SELECT * FROM { OJ a LEFT OUTER JOIN b ON a.id = b.id } JOIN { OJ c LEFT JOIN b b2 ON c.id = b2.id } ON c.id = a.id',
  'SELECT * FROM ta CROSS JOIN (tb JOIN tc USING (id)) CROSS JOIN (td JOIN ta AS t2 USING (id))',
  'SELECT * FROM (a)',
  'SELECT * FROM a JOIN (b) ON a.id = b.id',
  'SELECT * FROM (users PARTITION (p0))',
  'SELECT * FROM ((a JOIN b ON a.id = b.id) JOIN c ON c.id = b.id) JOIN d ON d.id = c.id',
  'SELECT * FROM ((SELECT id FROM users))',
  'SELECT * FROM (((SELECT id FROM users)))',
  'SELECT * FROM ((users, orders))',
  'SELECT * FROM a, (b JOIN c ON b.k = c.k), d',
  'SELECT * FROM a, ((b JOIN c ON b.k = c.k) JOIN d ON d.k = c.k)',
  'SELECT * FROM a JOIN LATERAL (SELECT 1 AS x) l ON TRUE JOIN b ON b.id = l.x',
  'SELECT * FROM (SELECT id FROM users)',
  'SELECT * FROM (a JOIN b ON a.id = b.id) JOIN (c JOIN d ON c.k = d.k) ON c.k = a.id',
  'SELECT * FROM (a JOIN b ON a.id = b.id) LEFT JOIN (c JOIN d ON c.k = d.k) ON c.k = a.id',
  'SELECT * FROM a LEFT JOIN b JOIN c ON b.id = c.aid ON a.id = b.aid',
  'SELECT * FROM a RIGHT JOIN b INNER JOIN c ON b.id = c.aid ON a.id = b.aid',
  'SELECT * FROM { OJ a STRAIGHT_JOIN b ON a.id = b.id }',
  'SELECT * FROM { OJ a NATURAL JOIN b }',
  'SELECT * FROM { OJ a LEFT OUTER JOIN b ON a.id = b.id }, c',
  'SELECT * FROM { OJ a LEFT OUTER JOIN b ON a.id = b.id }, { OJ c LEFT JOIN b b2 ON c.id = b2.id }',
  'SELECT * FROM (VALUES ROW(1, 2), ROW(3, 4)) AS t',
  'SELECT * FROM LATERAL (SELECT * FROM orders WHERE user_id = 1) AS o',
  'SELECT * FROM users u, LATERAL (SELECT 1) AS d(x)',
  'SELECT * FROM a JOIN (SELECT id FROM users) d JOIN orders o ON d.id = o.uid',
  '(SELECT id FROM t UNION SELECT id FROM u FOR UPDATE) UNION SELECT 1',
]

test('step 2g1 FROM structures stay on the fast path with MYSQL_FAST_ONLY_TRAP=1', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    for (const sql of ${JSON.stringify(STEP2G1_SQL)}) p.astify(sql, { database: 'MySQL' });
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

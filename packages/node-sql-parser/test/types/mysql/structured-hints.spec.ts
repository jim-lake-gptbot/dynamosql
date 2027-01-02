import { test } from 'node:test'
import assert from 'node:assert/strict'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';
import { isOptimizerHint, isSelect } from './types.guard.ts'

// Structured optimizer hints. Each hint is a typed object with a literal uppercase `name`. The
// release build (parser-loader.mjs) and the standalone Peggy build must produce the same hints.
// Expected values were checked against MySQL 8.4 in the zz_parser_chk scratch database: a hint MySQL
// rejects gives warning 1064 and the reader drops it or stops the list at that point.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()
const withLocations = { ...opts, parseOptions: { includeLocations: true } }

type Node = Record<string, unknown>

function hintsOf(sql: string, o: object = opts): unknown {
  return (parser.astify(sql, o) as Node).optimizer_hints
}

function bothBuilds(sql: string, o: object = opts): void {
  assert.deepStrictEqual(
    (parser.astify(sql, o) as Node).optimizer_hints,
    (peggy.astify(sql, o) as Node).optimizer_hints,
    sql,
  )
}

// Headline statement: one hint of each kind, in order.
test('headline statement gives the four structured hints in order', () => {
  const sql = 'SELECT /*+ QB_NAME(x) JOIN_PREFIX(a,b) INDEX(a idx_a,idx_b) SET_VAR(sort_buffer_size=16M) MAX_EXECUTION_TIME(500) */ 1 FROM a JOIN b ON a.id = b.id'
  assert.deepStrictEqual(hintsOf(sql), [
    { name: 'QB_NAME', queryBlock: 'x' },
    { name: 'JOIN_PREFIX', tables: [{ table: 'a' }, { table: 'b' }] },
    { name: 'INDEX', table: { table: 'a' }, indexes: ['idx_a', 'idx_b'] },
    { name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'number', value: 16, scale: 'M' } },
    { name: 'MAX_EXECUTION_TIME', value: 500 },
  ])
  bothBuilds(sql)
})

test('each hint name maps to its family', () => {
  const sql = 'SELECT /*+ BKA(a) NO_BKA(b) INDEX(a i1) JOIN_INDEX(a i2,i3) GROUP_INDEX(a i4) ORDER_INDEX(a i5) NO_ICP(a i6) */ 1 FROM a'
  assert.deepStrictEqual(hintsOf(sql), [
    { name: 'BKA', tables: [{ table: 'a' }] },
    { name: 'NO_BKA', tables: [{ table: 'b' }] },
    { name: 'INDEX', table: { table: 'a' }, indexes: ['i1'] },
    { name: 'JOIN_INDEX', table: { table: 'a' }, indexes: ['i2', 'i3'] },
    { name: 'GROUP_INDEX', table: { table: 'a' }, indexes: ['i4'] },
    { name: 'ORDER_INDEX', table: { table: 'a' }, indexes: ['i5'] },
    { name: 'NO_ICP', table: { table: 'a' }, indexes: ['i6'] },
  ])
  bothBuilds(sql)
})

test('empty table list and empty argument hints', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ NO_MERGE() */ 1'), [{ name: 'NO_MERGE', tables: [] }])
  assert.deepStrictEqual(hintsOf('SELECT /*+ JOIN_FIXED_ORDER() */ 1'), [{ name: 'JOIN_FIXED_ORDER' }])
  assert.equal(hintsOf('SELECT /*+ */ 1'), undefined)
  bothBuilds('SELECT /*+ NO_MERGE() */ 1')
  bothBuilds('SELECT /*+ JOIN_FIXED_ORDER() */ 1')
})

test('JOIN_ORDER keeps a query block on each table', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ JOIN_ORDER(a@q,b@r) */ 1 FROM a JOIN b ON a.id=b.id'), [
    { name: 'JOIN_ORDER', tables: [{ table: 'a', queryBlock: 'q' }, { table: 'b', queryBlock: 'r' }] },
  ])
})

test('index-level hint takes a query block on the table and a comma-separated index list', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ NO_INDEX(t@q i1,i2) */ 1 FROM t'), [
    { name: 'NO_INDEX', table: { table: 't', queryBlock: 'q' }, indexes: ['i1', 'i2'] },
  ])
})

test('strategies for SEMIJOIN and SUBQUERY', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ SEMIJOIN(FIRSTMATCH,LOOSESCAN) SUBQUERY(MATERIALIZATION) */ 1'), [
    { name: 'SEMIJOIN', strategies: ['FIRSTMATCH', 'LOOSESCAN'] },
    { name: 'SUBQUERY', strategy: 'MATERIALIZATION' },
  ])
})

test('backticks in a query block name are unescaped', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ QB_NAME(`a``b`) */ 1'), [{ name: 'QB_NAME', queryBlock: 'a`b' }])
  assert.deepStrictEqual(hintsOf('SELECT /*+ QB_NAME(`a)b`) */ 1'), [{ name: 'QB_NAME', queryBlock: 'a)b' }])
})

test('SET_VAR quoted string keeps commas, parens and an equals sign', () => {
  assert.deepStrictEqual(hintsOf("SELECT /*+ SET_VAR(sql_mode='a,b (c') */ 1"), [
    { name: 'SET_VAR', variable: 'sql_mode', value: { type: 'string', value: 'a,b (c' } },
  ])
  bothBuilds("SELECT /*+ SET_VAR(sql_mode='a,b (c') */ 1")
})

test('SET_VAR with a lowercase scale is an identifier, not a scaled number', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ SET_VAR(sort_buffer_size=16m) */ 1'), [
    { name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'identifier', value: '16m' } },
  ])
})

test('SET_VAR accepts the largest uint64 as an exact large number', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ SET_VAR(max_heap_table_size=18446744073709551615) */ 1'), [
    { name: 'SET_VAR', variable: 'max_heap_table_size', value: { type: 'large_number', value: '18446744073709551615' } },
  ])
})

test('SET_VAR rejects a value above uint64 and a scaled value at or above 2^63', () => {
  assert.equal(hintsOf('SELECT /*+ SET_VAR(max_heap_table_size=18446744073709551616) */ 1'), undefined)
  assert.equal(hintsOf('SELECT /*+ SET_VAR(max_heap_table_size=8796093022208M) */ 1'), undefined)
  assert.deepStrictEqual(hintsOf('SELECT /*+ SET_VAR(max_heap_table_size=8796093022207M) */ 1'), [
    { name: 'SET_VAR', variable: 'max_heap_table_size', value: { type: 'number', value: 8796093022207, scale: 'M' } },
  ])
})

test('MAX_EXECUTION_TIME boundary: 4294967295 kept, 4294967296 dropped', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ MAX_EXECUTION_TIME(4294967295) */ 1'), [
    { name: 'MAX_EXECUTION_TIME', value: 4294967295 },
  ])
  assert.equal(hintsOf('SELECT /*+ MAX_EXECUTION_TIME(4294967296) */ 1'), undefined)
})

test('placement: the second hint comment in a window is ignored', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ QB_NAME(a) */ /*+ QB_NAME(b) */ 1'), [{ name: 'QB_NAME', queryBlock: 'a' }])
  assert.deepStrictEqual(hintsOf('SELECT/*+QB_NAME(a)*/ 1'), [{ name: 'QB_NAME', queryBlock: 'a' }])
})

test('placement: a malformed body keeps the valid prefix', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ QB_NAME(a) BROKEN( QB_NAME(b) */ 1'), [{ name: 'QB_NAME', queryBlock: 'a' }])
  assert.deepStrictEqual(hintsOf('SELECT /*+ QB_NAME(a), QB_NAME(b) */ 1'), [{ name: 'QB_NAME', queryBlock: 'a' }])
})

test('placement: a bad first hint leaves no optimizer_hints field', () => {
  assert.equal(hintsOf('SELECT /*+ QB_NAME */ 1'), undefined)
})

test('an unknown hint name passes through as a generic entry', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ UNKNOWN_HINT(a) */ 1'), [{ name: 'UNKNOWN_HINT', raw: 'a' }])
  assert.deepStrictEqual(hintsOf('SELECT /*+ CONSISTENT() */ 1'), [{ name: 'CONSISTENT', raw: '' }])
  assert.deepStrictEqual(hintsOf('SELECT /*+ CONSISTENT */ 1'), [{ name: 'CONSISTENT', raw: null }])
  assert.deepStrictEqual(hintsOf('SELECT /*+ FOO(a(b)) */ 1'), [{ name: 'FOO', raw: 'a(b)' }])
})

test('generic hint arguments preserve quoted parentheses and the next hint', () => {
  for (const raw of ["')'", '"("', '`a``)`', "f('a''(','b')", "'a\\')'"]) {
    const sql = `SELECT /*+ FUTURE(${raw}) QB_NAME(q) */ 1`
    const expected = [{ name: 'FUTURE', raw }, { name: 'QB_NAME', queryBlock: 'q' }]
    assert.deepStrictEqual(hintsOf(sql), expected, sql)
    bothBuilds(sql)
    assert.deepStrictEqual(hintsOf(parser.sqlify(parser.astify(sql, opts), opts)), expected, sql)
  }
  assert.deepStrictEqual(hintsOf("SELECT /*+ QB_NAME(q) FUTURE(') */ 1"), [{ name: 'QB_NAME', queryBlock: 'q' }])
})

test('an unknown hint name with no closing parenthesis is a syntax error', () => {
  assert.equal(hintsOf('SELECT /*+ FOO(a */ 1'), undefined)
})

test('CONSISTENT() in a UNION is on the top node', () => {
  const ast = parser.astify('SELECT /*+ CONSISTENT() */ 1 UNION SELECT 2', opts) as Node
  assert.deepStrictEqual(ast.optimizer_hints, [{ name: 'CONSISTENT', raw: '' }])
})

test('placement: a hint after a valid prefix that MySQL rejects stops the list', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ QB_NAME(x) BKA(a) */ 1 FROM a'), [
    { name: 'QB_NAME', queryBlock: 'x' },
    { name: 'BKA', tables: [{ table: 'a' }] },
  ])
})

test('rejected forms: schema qualifiers, space-separated indexes, wrong separators', () => {
  for (const sql of [
    'SELECT /*+ NO_MERGE(db.t) */ 1 FROM t',
    'SELECT /*+ INDEX(db.t i1) */ 1 FROM t',
    'SELECT /*+ JOIN_ORDER(a@q b) */ 1 FROM a JOIN b ON a.id=b.id',
    'SELECT /*+ NO_INDEX(t i1 i2) */ 1 FROM t',
    'SELECT /*+ SET_VAR(sort_buffer_size=16M,max_heap_table_size=1) */ 1',
  ]) {
    assert.equal(hintsOf(sql), undefined, sql)
  }
})

test('a comment-terminator-free SQL fixture with an unterminated hint comment is a syntax error', () => {
  assert.throws(() => parser.astify('SELECT /*+ QB_NAME(a) */ 1 /* unterminated', opts))
  assert.throws(() => parser.astify('SELECT /*+ QB_NAME(a) 1', opts))
  assert.throws(() => peggy.astify('SELECT /*+ QB_NAME(a) 1', opts))
})

test('sqlify writes hints with backticked identifiers and reparses to the same hints', () => {
  const sql = 'SELECT /*+ QB_NAME(x) JOIN_PREFIX(a,b) INDEX(a idx_a,idx_b) SET_VAR(sort_buffer_size=16M) MAX_EXECUTION_TIME(500) */ 1 FROM a JOIN b ON a.id = b.id'
  const ast = parser.astify(sql, opts)
  const printed = parser.sqlify(ast, opts)
  assert.deepStrictEqual((parser.astify(printed, opts) as Node).optimizer_hints, (ast as Node).optimizer_hints, printed)
})

test('sqlify writes generic hints back as NAME(raw), NAME() or NAME', () => {
  for (const sql of ['SELECT /*+ UNKNOWN(x) */ 1', 'SELECT /*+ CONSISTENT() */ 1', 'SELECT /*+ CONSISTENT */ 1']) {
    const printed = parser.sqlify(parser.astify(sql, opts), opts)
    assert.equal(printed, sql, printed)
  }
})

test('editing a table, an index and a value then sqlify and reparse keeps the edits, and the input is not mutated', () => {
  const sql = 'SELECT /*+ NO_INDEX(t i1) SET_VAR(sort_buffer_size=16M) */ 1 FROM t'
  const ast = parser.astify(sql, opts) as Node
  const original = structuredClone(ast.optimizer_hints)
  const edited = structuredClone(ast)
  const hints = edited.optimizer_hints as Array<Record<string, unknown>>
  hints[0].table = { table: 'u', queryBlock: 'q' }
  hints[0].indexes = ['i9']
  hints[1].value = { type: 'number', value: 32, scale: 'K' }
  const printed = parser.sqlify(edited as never, opts)
  assert.deepStrictEqual((parser.astify(printed, opts) as Node).optimizer_hints, edited.optimizer_hints, printed)
  assert.deepStrictEqual(ast.optimizer_hints, original, 'the input AST must not change')
})

test('includeLocations keeps the same hints as the default parse', () => {
  const sql = 'SELECT /*+ QB_NAME(x) JOIN_ORDER(a@q,b@r) */ 1 FROM a JOIN b ON a.id=b.id'
  assert.deepStrictEqual(hintsOf(sql, withLocations), hintsOf(sql))
  bothBuilds(sql, withLocations)
})

test('a select with hints passes the isSelect guard', () => {
  const ast = parser.astify('SELECT /*+ QB_NAME(x) SET_VAR(sort_buffer_size=16M) */ 1', opts)
  assert.equal(isSelect(ast), true)
})

test('guard rejects a hint with a lowercase name', () => {
  const ast = parser.astify('SELECT /*+ QB_NAME(x) */ 1', opts) as Node
  const hints = ast.optimizer_hints as Array<Record<string, unknown>>
  hints[0].name = 'qb_name'
  assert.equal(isSelect(ast), false)
})

test('guard rejects a MAX_EXECUTION_TIME with a string value', () => {
  const ast = parser.astify('SELECT /*+ MAX_EXECUTION_TIME(500) */ 1', opts) as Node
  const hints = ast.optimizer_hints as Array<Record<string, unknown>>
  hints[0].value = '500'
  assert.equal(isSelect(ast), false)
})

test('guard rejects the legacy raw { name, args } shape', () => {
  assert.equal(isOptimizerHint({ name: 'QB_NAME', args: 'x' }), false)
  assert.equal(isOptimizerHint({ name: 'QB_NAME', queryBlock: 'x' }), true)
})

test('guard rejects a table entry missing its name field', () => {
  const ast = parser.astify('SELECT /*+ NO_MERGE(t) */ 1 FROM t', opts) as Node
  const hints = ast.optimizer_hints as Array<Record<string, unknown>>
  hints[0].tables = [{}]
  assert.equal(isSelect(ast), false)
})

test('guard rejects a SET_VAR whose value has no type discriminator', () => {
  const ast = parser.astify('SELECT /*+ SET_VAR(sort_buffer_size=16M) */ 1', opts) as Node
  const hints = ast.optimizer_hints as Array<Record<string, unknown>>
  hints[0].value = { value: 16, scale: 'M' }
  assert.equal(isSelect(ast), false)
})

// ---- Hint regressions (BENCH_TODO_STATUS.md). Expected values are literals, not reader output. ----

const HEADLINE_SQL = 'SELECT /*+ QB_NAME( outer_q ) RESOURCE_GROUP( grp )\n           MAX_EXECUTION_TIME( 500 ) SET_VAR( sort_buffer_size = 16M ) */ 1'
const HEADLINE_HINTS = [
  { name: 'QB_NAME', queryBlock: 'outer_q' },
  { name: 'RESOURCE_GROUP', group: 'grp' },
  { name: 'MAX_EXECUTION_TIME', value: 500 },
  { name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'number', value: 16, scale: 'M' } },
]

function parseHints(sql: string, o: object, api: 'astify' | 'parse', which: 'release' | 'peggy'): unknown {
  const p = which === 'release' ? parser : peggy
  const ast = api === 'astify' ? p.astify(sql, o) : (p.parse(sql, o) as { ast: unknown }).ast
  return (ast as Node).optimizer_hints
}

test('headline comment gives the four hints in order on both APIs, both builds and with locations', () => {
  for (const which of ['release', 'peggy'] as const) {
    for (const api of ['astify', 'parse'] as const) {
      for (const o of [opts, withLocations]) {
        assert.deepStrictEqual(parseHints(HEADLINE_SQL, o, api, which), HEADLINE_HINTS, `${which} ${api}`)
      }
    }
  }
  const ast = parser.astify(HEADLINE_SQL, opts)
  assert.equal(isSelect(ast), true)
  const printed = parser.sqlify(ast, opts)
  assert.deepStrictEqual(hintsOf(printed), HEADLINE_HINTS, printed)
})

const HEADLINE_HINT_ALONE: Array<[string, string, Node]> = [
  ['QB_NAME', 'QB_NAME( outer_q )', { name: 'QB_NAME', queryBlock: 'outer_q' }],
  ['RESOURCE_GROUP', 'RESOURCE_GROUP( grp )', { name: 'RESOURCE_GROUP', group: 'grp' }],
  ['MAX_EXECUTION_TIME', 'MAX_EXECUTION_TIME( 500 )', { name: 'MAX_EXECUTION_TIME', value: 500 }],
  ['SET_VAR', 'SET_VAR( sort_buffer_size = 16M )', { name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'number', value: 16, scale: 'M' } }],
]

for (const [label, text, expected] of HEADLINE_HINT_ALONE) {
  test(`headline hint alone: ${label}`, () => {
    const alone = `SELECT /*+ ${text} */ 1`
    assert.deepStrictEqual(hintsOf(alone), [expected], alone)
    bothBuilds(alone)
  })

  test(`headline hint between BKA(a) and INDEX(a i1): ${label}`, () => {
    const sql = `SELECT /*+ BKA(a) ${text} INDEX(a i1) */ 1 FROM a`
    assert.deepStrictEqual(hintsOf(sql), [
      { name: 'BKA', tables: [{ table: 'a' }] },
      expected,
      { name: 'INDEX', table: { table: 'a' }, indexes: ['i1'] },
    ], sql)
    bothBuilds(sql)
  })
}

// ---- All 37 supported hint names, table-driven across padding forms. ----

const PADDINGS: Array<[string, string, string]> = [
  ['compact', '(', ')'],
  ['one space after (', '( ', ')'],
  ['tab', '(\t', ')'],
  ['LF', '(\n', ')'],
  ['CRLF', '(\r\n', ')'],
  ['mixed padding', '( \t\r\n', ' \t\n)'],
  ['space before )', '(', ' )'],
]

const HINT_ROWS: Array<[string, string, Node]> = [
  ['JOIN_PREFIX', 'a,b', { name: 'JOIN_PREFIX', tables: [{ table: 'a' }, { table: 'b' }] }],
  ['JOIN_ORDER', 'a,b', { name: 'JOIN_ORDER', tables: [{ table: 'a' }, { table: 'b' }] }],
  ['JOIN_SUFFIX', 'a', { name: 'JOIN_SUFFIX', tables: [{ table: 'a' }] }],
  ['BKA', 'a', { name: 'BKA', tables: [{ table: 'a' }] }],
  ['NO_BKA', 'a', { name: 'NO_BKA', tables: [{ table: 'a' }] }],
  ['BNL', 'a', { name: 'BNL', tables: [{ table: 'a' }] }],
  ['NO_BNL', 'a', { name: 'NO_BNL', tables: [{ table: 'a' }] }],
  ['HASH_JOIN', 'a', { name: 'HASH_JOIN', tables: [{ table: 'a' }] }],
  ['NO_HASH_JOIN', 'a', { name: 'NO_HASH_JOIN', tables: [{ table: 'a' }] }],
  ['MERGE', 'a', { name: 'MERGE', tables: [{ table: 'a' }] }],
  ['NO_MERGE', 'a', { name: 'NO_MERGE', tables: [{ table: 'a' }] }],
  ['DERIVED_CONDITION_PUSHDOWN', 'a', { name: 'DERIVED_CONDITION_PUSHDOWN', tables: [{ table: 'a' }] }],
  ['NO_DERIVED_CONDITION_PUSHDOWN', 'a', { name: 'NO_DERIVED_CONDITION_PUSHDOWN', tables: [{ table: 'a' }] }],
  ['INDEX', 'a i1,i2', { name: 'INDEX', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['NO_INDEX', 'a i1,i2', { name: 'NO_INDEX', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['INDEX_MERGE', 'a i1,i2', { name: 'INDEX_MERGE', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['NO_INDEX_MERGE', 'a i1,i2', { name: 'NO_INDEX_MERGE', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['MRR', 'a i1,i2', { name: 'MRR', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['NO_MRR', 'a i1,i2', { name: 'NO_MRR', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['SKIP_SCAN', 'a i1,i2', { name: 'SKIP_SCAN', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['NO_SKIP_SCAN', 'a i1,i2', { name: 'NO_SKIP_SCAN', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['JOIN_INDEX', 'a i1,i2', { name: 'JOIN_INDEX', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['NO_JOIN_INDEX', 'a i1,i2', { name: 'NO_JOIN_INDEX', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['GROUP_INDEX', 'a i1,i2', { name: 'GROUP_INDEX', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['NO_GROUP_INDEX', 'a i1,i2', { name: 'NO_GROUP_INDEX', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['ORDER_INDEX', 'a i1,i2', { name: 'ORDER_INDEX', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['NO_ORDER_INDEX', 'a i1,i2', { name: 'NO_ORDER_INDEX', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['NO_ICP', 'a i1,i2', { name: 'NO_ICP', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['NO_RANGE_OPTIMIZATION', 'a i1,i2', { name: 'NO_RANGE_OPTIMIZATION', table: { table: 'a' }, indexes: ['i1', 'i2'] }],
  ['JOIN_FIXED_ORDER', '', { name: 'JOIN_FIXED_ORDER' }],
  ['SEMIJOIN', 'FIRSTMATCH,LOOSESCAN', { name: 'SEMIJOIN', strategies: ['FIRSTMATCH', 'LOOSESCAN'] }],
  ['NO_SEMIJOIN', 'DUPSWEEDOUT', { name: 'NO_SEMIJOIN', strategies: ['DUPSWEEDOUT'] }],
  ['SUBQUERY', 'MATERIALIZATION', { name: 'SUBQUERY', strategy: 'MATERIALIZATION' }],
  ['QB_NAME', 'q', { name: 'QB_NAME', queryBlock: 'q' }],
  ['RESOURCE_GROUP', 'grp', { name: 'RESOURCE_GROUP', group: 'grp' }],
  ['MAX_EXECUTION_TIME', '500', { name: 'MAX_EXECUTION_TIME', value: 500 }],
  ['SET_VAR', 'sort_buffer_size=16M', { name: 'SET_VAR', variable: 'sort_buffer_size', value: { type: 'number', value: 16, scale: 'M' } }],
]

// Quoted identifiers, scoped tables, index lists, strategies and quoted SET_VAR values.
const ARG_ROWS: Array<[string, string, Node]> = [
  ['BKA', '`a`', { name: 'BKA', tables: [{ table: 'a' }] }],
  ['JOIN_ORDER', '`a`@`q`,b@r', { name: 'JOIN_ORDER', tables: [{ table: 'a', queryBlock: 'q' }, { table: 'b', queryBlock: 'r' }] }],
  ['NO_INDEX', 't@q i1,i2', { name: 'NO_INDEX', table: { table: 't', queryBlock: 'q' }, indexes: ['i1', 'i2'] }],
  ['NO_INDEX', '`t`@`q` `i1`', { name: 'NO_INDEX', table: { table: 't', queryBlock: 'q' }, indexes: ['i1'] }],
  ['INDEX', '`a` `i 1`', { name: 'INDEX', table: { table: 'a' }, indexes: ['i 1'] }],
  ['QB_NAME', '`a)b`', { name: 'QB_NAME', queryBlock: 'a)b' }],
  ['SET_VAR', "sql_mode='a, (b) c'", { name: 'SET_VAR', variable: 'sql_mode', value: { type: 'string', value: 'a, (b) c' } }],
  ['SET_VAR', 'sql_mode="a, (b) c"', { name: 'SET_VAR', variable: 'sql_mode', value: { type: 'string', value: 'a, (b) c' } }],
]

function paddedSql(name: string, args: string, open: string, close: string): string {
  return `SELECT /*+ ${name}${open}${args}${close} */ 1 FROM a JOIN b ON a.id = b.id`
}

for (const [name, args, expected] of HINT_ROWS) {
  test(`${name} parses with every padding form on both builds`, () => {
    assert.equal(HINT_ROWS.length, 37)
    for (const [, open, close] of PADDINGS) {
      const sql = paddedSql(name, args, open, close)
      assert.deepStrictEqual(hintsOf(sql), [expected], sql)
      bothBuilds(sql)
    }
  })
}

for (const [name, args, expected] of ARG_ROWS) {
  test(`${name}(${args}) parses with every padding form on both builds`, () => {
    for (const [, open, close] of PADDINGS) {
      const sql = paddedSql(name, args, open, close)
      assert.deepStrictEqual(hintsOf(sql), [expected], sql)
      bothBuilds(sql)
    }
  })
}

// ---- Required separators: INDEX(ti) is a table with no index list, INDEX(t i) names index i. ----

test('required separators: INDEX(ti) is one table, INDEX(t i) adds an index', () => {
  assert.deepStrictEqual(hintsOf('SELECT /*+ INDEX(ti) */ 1 FROM ti'), [
    { name: 'INDEX', table: { table: 'ti' }, indexes: [] },
  ])
  assert.deepStrictEqual(hintsOf('SELECT /*+ INDEX(t i) */ 1 FROM t'), [
    { name: 'INDEX', table: { table: 't' }, indexes: ['i'] },
  ])
})

test('required separators: a missing space or comma between names stops the hint', () => {
  for (const sql of [
    'SELECT /*+ INDEX(t,i) */ 1 FROM t',
    'SELECT /*+ BKA(a b) */ 1 FROM a JOIN b ON a.id=b.id',
    'SELECT /*+ NO_MERGE(a b) */ 1 FROM a',
  ]) {
    assert.equal(hintsOf(sql), undefined, sql)
    bothBuilds(sql)
  }
})

// ---- Negative placement and recovery cases. ----

test('an unknown hint passes through in order', () => {
  const sql = 'SELECT /*+ QB_NAME( q ) UNKNOWN(x) INDEX(t i) */ 1 FROM t'
  assert.deepStrictEqual(hintsOf(sql), [
    { name: 'QB_NAME', queryBlock: 'q' },
    { name: 'UNKNOWN', raw: 'x' },
    { name: 'INDEX', table: { table: 't' }, indexes: ['i'] },
  ], sql)
  bothBuilds(sql)
})

test('an unknown hint before a known one is kept, with the unknown one first', () => {
  const sql = 'SELECT /*+ UNKNOWN(x) QB_NAME(q) */ 1'
  assert.deepStrictEqual(hintsOf(sql), [
    { name: 'UNKNOWN', raw: 'x' },
    { name: 'QB_NAME', queryBlock: 'q' },
  ], sql)
  bothBuilds(sql)
})

test('a bad first hint leaves no own optimizer_hints property', () => {
  const ast = peggy.astify('SELECT /*+ QB_NAME */ 1', opts) as Node
  assert.equal(Object.prototype.hasOwnProperty.call(ast, 'optimizer_hints'), false)
  const parsed = parser.astify('SELECT /*+ QB_NAME */ 1', opts) as Node
  assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'optimizer_hints'), false)
})

test('CONSISTENT() on UPDATE and DELETE is on the statement node', () => {
  assert.deepStrictEqual((parser.astify('UPDATE /*+ CONSISTENT() */ t SET a=1 WHERE id=1', opts) as Node).optimizer_hints, [{ name: 'CONSISTENT', raw: '' }])
  assert.deepStrictEqual((parser.astify('DELETE /*+ CONSISTENT() */ FROM t WHERE id=1', opts) as Node).optimizer_hints, [{ name: 'CONSISTENT', raw: '' }])
})

test('a comma between hint calls stops the list', () => {
  const sql = 'SELECT /*+ QB_NAME(a), BKA(a) */ 1 FROM a'
  assert.deepStrictEqual(hintsOf(sql), [{ name: 'QB_NAME', queryBlock: 'a' }], sql)
  bothBuilds(sql)
})

test('a second hint comment after the first is ignored', () => {
  const sql = 'SELECT /*+ QB_NAME(a) */ /*+ BKA(a) */ 1 FROM a'
  assert.deepStrictEqual(hintsOf(sql), [{ name: 'QB_NAME', queryBlock: 'a' }], sql)
  bothBuilds(sql)
})

test('an ordinary comment before the hint comment means no hint', () => {
  const sql = 'SELECT /* ordinary */ /*+ QB_NAME( x ) */ 1'
  assert.equal(hintsOf(sql), undefined, sql)
  bothBuilds(sql)
})

test('EXPLAIN keeps only the hint on the inner SELECT', () => {
  const sql = 'EXPLAIN /*+ QB_NAME( x ) */ SELECT /*+ QB_NAME( y ) */ 1'
  const ast = parser.astify(sql, opts) as Node
  assert.equal(Object.prototype.hasOwnProperty.call(ast, 'optimizer_hints'), false, sql)
  assert.deepStrictEqual((ast.expr as Node).optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'y' }], sql)
  assert.deepStrictEqual((peggy.astify(sql, opts) as Node & { expr: Node }).expr.optimizer_hints, [{ name: 'QB_NAME', queryBlock: 'y' }], sql)
})

test('FOR UPDATE and ON DUPLICATE KEY UPDATE open no hint window', () => {
  for (const sql of [
    'SELECT * FROM b FOR UPDATE /*+ QB_NAME(x) */',
    'INSERT INTO b VALUES (1) ON DUPLICATE KEY UPDATE /*+ QB_NAME(x) */ id = 2',
  ]) {
    const ast = parser.astify(sql, opts) as Node
    assert.equal(Object.prototype.hasOwnProperty.call(ast, 'optimizer_hints'), false, sql)
    bothBuilds(sql)
  }
})

test('CTE seed, step and main each keep only their own QB_NAME', () => {
  const sql = 'WITH c AS (SELECT /*+ QB_NAME( seed ) */ 1 UNION ALL SELECT /*+ QB_NAME( step ) */ 2) SELECT /*+ QB_NAME( main ) */ * FROM c'
  const owners = (api: Node): unknown => {
    const withEntry = (api.with as Array<{ stmt: { ast: Node } }>)[0]
    return {
      seed: withEntry.stmt.ast.optimizer_hints,
      step: (withEntry.stmt.ast._next as Node).optimizer_hints,
      main: api.optimizer_hints,
    }
  }
  const expected = {
    seed: [{ name: 'QB_NAME', queryBlock: 'seed' }],
    step: [{ name: 'QB_NAME', queryBlock: 'step' }],
    main: [{ name: 'QB_NAME', queryBlock: 'main' }],
  }
  assert.deepStrictEqual(owners(parser.astify(sql, opts) as Node), expected)
  assert.deepStrictEqual(owners(peggy.astify(sql, opts) as Node), expected)
  assert.equal(isSelect(parser.astify(sql, opts)), true)
})

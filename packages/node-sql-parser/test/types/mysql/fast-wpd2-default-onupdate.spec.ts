import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// WP-D2 default-value / column-option proofs (corpus ids ddl/show_create.sql#5,
// memory/memory_default_timestamp.sql#4, memory/memory_on_update.sql#27, plus the table-option
// comments memory/memory_table_comment.sql#4–5 and the CONSTRAINT form memory/memory_unique.sql#21
// and the generic DEFAULT call memory/memory_default_expr_error.sql#14).
//  - default_expr (grammar :1407) is `KW_DEFAULT __ ce:expr`, so a quoted default is a decoded
//    literal_string: `''` and unrecognized backslash escapes stay raw, \b \f \n \r \t \uXXXX decode
//    (escape_char). The scanner's string value applies the same rules, so token.value is the value.
//  - DEFAULT scalar times: scalar_time_func bare → name [{origin, CANONICAL UPPER}]; with parens →
//    scalar_func branch → name [{default, CANONICAL UPPER}] + expr_list args (grammar :5869). NOW is
//    the generic branch: name text as typed. CURRENT_TIMESTAMP()/NOW(n) were already modeled;
//    LOCALTIME/LOCALTIMESTAMP with parens and bare LOCALTIME are added.
//  - on_update_current_timestamp (grammar :5466): CURRENT_TIMESTAMP/LOCALTIMESTAMP/LOCALTIME
//    canonical-uppercase keyword with optional ( expr_list? ) — an empty list is expr null — or NOW
//    (input-case literal) with REQUIRED parentheses.
//  - table_option COMMENT (grammar :2569): value = `'${literal_string.value}'` — the decoded text
//    re-wrapped in quotes, not the raw input. Column COMMENT stores the node value.
//  - create_constraint_unique (grammar :2399): optional `CONSTRAINT [name]` prefix; the node adds
//    `constraint` (name or null) and `keyword` 'constraint' with the same key order as the plain
//    UNIQUE form.
//  - func_call's final generic branch (grammar :5886) accepts any bare non-reserved name that no
//    earlier alternative claims, producing the same node shape as the curated SIMPLE_FUNCTIONS set;
//    LOCALTIME/LOCALTIMESTAMP/GET_FORMAT keep declining (their branches differ).
// MySQL 8.4 accepted every fixture form (zz_parser_chk session 2026-12-29); the no_such_fn() shapes
// are runtime-1305 forms (memory_default_expr_error.sql), so they are spec pins only.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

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

function assertBytesMatchPeggy(sql: string): void {
  assert.equal(JSON.stringify(parser.astify(sql, opts)), JSON.stringify(peggy.astify(sql, opts)), sql)
  assert.equal(JSON.stringify(parser.parse(sql, opts)), JSON.stringify(peggy.parse(sql, opts)), sql)
}

const TS_DEF = [
  'CREATE TEMPORARY TABLE ts_def (',
  '  id INT PRIMARY KEY,',
  '  dt0 DATETIME DEFAULT CURRENT_TIMESTAMP,',
  '  dt1 DATETIME(1) DEFAULT CURRENT_TIMESTAMP(1),',
  '  dt3 DATETIME(3) DEFAULT CURRENT_TIMESTAMP(3),',
  '  dt6 DATETIME(6) DEFAULT CURRENT_TIMESTAMP(6),',
  '  dtf DATETIME DEFAULT CURRENT_TIMESTAMP(),',
  '  dtn DATETIME(2) DEFAULT NOW(2),',
  '  dtl DATETIME DEFAULT LOCALTIME,',
  '  dtlt DATETIME(4) DEFAULT LOCALTIMESTAMP(4),',
  '  dtp DATETIME DEFAULT (CURRENT_TIMESTAMP)',
  ')',
].join('\n')

const OU_SYN = [
  'CREATE TEMPORARY TABLE ou_syn (',
  '  id INT PRIMARY KEY,',
  '  v INT DEFAULT 0,',
  '  a DATETIME(0) DEFAULT NOW() ON UPDATE NOW(),',
  '  b DATETIME(3) DEFAULT NOW(3) ON UPDATE NOW(3),',
  '  c DATETIME(6) DEFAULT LOCALTIME(6) ON UPDATE LOCALTIME(6),',
  '  d DATETIME(6) DEFAULT LOCALTIMESTAMP(6) ON UPDATE LOCALTIMESTAMP(6)',
  ')',
].join('\n')

const SHOW_CREATE5 = [
  'CREATE TEMPORARY TABLE show_create_defaults (',
  '  i INT NOT NULL,',
  "  j INT NOT NULL DEFAULT 5,",
  '  neg INT NOT NULL DEFAULT -7,',
  "  s VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci DEFAULT 'abc',",
  "  quoted VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci NOT NULL DEFAULT 'it''s',",
  "  slashed VARCHAR(10) CHARACTER SET utf8mb4 COLLATE utf8mb4_0900_ai_ci DEFAULT 'a\\\\b',",
  '  dec_default DECIMAL(10,2) DEFAULT 1.5,',
  '  dbl DOUBLE DEFAULT 2.5,',
  '  flag BOOLEAN DEFAULT TRUE,',
  '  nullable_default INT DEFAULT 5,',
  '  explicit_null INT DEFAULT NULL,',
  '  plain_null INT,',
  "  d DATE DEFAULT '2024-01-02',",
  "  dt DATETIME DEFAULT '2024-01-02 03:04:05',",
  "  dt3 DATETIME(3) NOT NULL DEFAULT '2024-01-02 03:04:05.123',",
  "  t TIME DEFAULT '10:11:12',",
  '  dec0 DECIMAL(5,0) NOT NULL DEFAULT 3',
  ') ENGINE=MEMORY',
].join('\n')

const PINS: Array<{ sql: string, tl: string[], cl: string[] }> = [
  { sql: TS_DEF, tl: ['create::null::ts_def'], cl: [
    'select::null::id', 'create::null::id', 'select::null::dt0', 'create::null::dt0',
    'select::null::dt1', 'create::null::dt1', 'select::null::dt3', 'create::null::dt3',
    'select::null::dt6', 'create::null::dt6', 'select::null::dtf', 'create::null::dtf',
    'select::null::dtn', 'create::null::dtn', 'select::null::dtl', 'create::null::dtl',
    'select::null::dtlt', 'create::null::dtlt', 'select::null::dtp', 'create::null::dtp',
  ] },
  { sql: OU_SYN, tl: ['create::null::ou_syn'], cl: [
    'select::null::id', 'create::null::id', 'select::null::v', 'create::null::v',
    'select::null::a', 'create::null::a', 'select::null::b', 'create::null::b',
    'select::null::c', 'create::null::c', 'select::null::d', 'create::null::d',
  ] },
  { sql: SHOW_CREATE5, tl: ['create::null::show_create_defaults'], cl: [
    'select::null::i', 'create::null::i', 'select::null::j', 'create::null::j',
    'select::null::neg', 'create::null::neg', 'select::null::s', 'create::null::s',
    'select::null::quoted', 'create::null::quoted', 'select::null::slashed', 'create::null::slashed',
    'select::null::dec_default', 'create::null::dec_default', 'select::null::dbl', 'create::null::dbl',
    'select::null::flag', 'create::null::flag', 'select::null::nullable_default', 'create::null::nullable_default',
    'select::null::explicit_null', 'create::null::explicit_null', 'select::null::plain_null', 'create::null::plain_null',
    'select::null::d', 'create::null::d', 'select::null::dt', 'create::null::dt',
    'select::null::dt3', 'create::null::dt3', 'select::null::t', 'create::null::t',
    'select::null::dec0', 'create::null::dec0',
  ] },
  // Table-option comments with doubling and backslash escapes.
  { sql: "CREATE TABLE tc_quoted (id INT) ENGINE=MEMORY COMMENT='it''s a ''test'''", tl: ['create::null::tc_quoted'], cl: ['select::null::id', 'create::null::id'] },
  { sql: "CREATE TABLE tc_backslash (id INT) ENGINE=MEMORY COMMENT='a\\\\b'", tl: ['create::null::tc_backslash'], cl: ['select::null::id', 'create::null::id'] },
  { sql: "CREATE TABLE wpd2_cmtq (id INT) ENGINE=MEMORY COMMENT='it''s a ''test'''", tl: ['create::null::wpd2_cmtq'], cl: ['select::null::id', 'create::null::id'] },
  { sql: "CREATE TABLE wpd2_ccmt (id INT COMMENT 'it''s', n INT COMMENT 'a\\\\b')", tl: ['create::null::wpd2_ccmt'], cl: ['select::null::id', 'create::null::id', 'select::null::n', 'create::null::n'] },
  // Column-comment and default forms (fixtures).
  { sql: 'CREATE TEMPORARY TABLE wpd2_tsd (dtl DATETIME DEFAULT LOCALTIME, dtlt DATETIME(4) DEFAULT LOCALTIMESTAMP(4), dtf DATETIME DEFAULT CURRENT_TIMESTAMP(), dtn DATETIME(2) DEFAULT NOW(2), dtp DATETIME DEFAULT (CURRENT_TIMESTAMP), dtb DATETIME DEFAULT LOCALTIMESTAMP, dts DATETIME DEFAULT (NOW()), dtsl DATETIME DEFAULT (LOCALTIME(3)))', tl: ['create::null::wpd2_tsd'], cl: ['select::null::dtl', 'create::null::dtl', 'select::null::dtlt', 'create::null::dtlt', 'select::null::dtf', 'create::null::dtf', 'select::null::dtn', 'create::null::dtn', 'select::null::dtp', 'create::null::dtp', 'select::null::dtb', 'create::null::dtb', 'select::null::dts', 'create::null::dts', 'select::null::dtsl', 'create::null::dtsl'] },
  { sql: 'CREATE TEMPORARY TABLE wpd2_ou2 (a DATETIME(0) DEFAULT NOW() ON UPDATE NOW(), c DATETIME(6) DEFAULT LOCALTIME(6) ON UPDATE LOCALTIME(6), e TIMESTAMP NULL ON UPDATE CURRENT_TIMESTAMP, f DATETIME DEFAULT LOCALTIME ON UPDATE LOCALTIME)', tl: ['create::null::wpd2_ou2'], cl: ['select::null::a', 'create::null::a', 'select::null::c', 'create::null::c', 'select::null::e', 'create::null::e', 'select::null::f', 'create::null::f'] },
  { sql: 'CREATE TEMPORARY TABLE u_named (id INT PRIMARY KEY, a INT, b INT, CONSTRAINT u_ab UNIQUE (a, b))', tl: ['create::null::u_named'], cl: ['select::null::id', 'create::null::id', 'select::null::a', 'create::null::a', 'select::null::b', 'create::null::b'] },
  { sql: 'CREATE TEMPORARY TABLE wpd2_un2 (id INT PRIMARY KEY, a INT, b INT, CONSTRAINT u_ab UNIQUE (a, b), CONSTRAINT UNIQUE (a), CONSTRAINT `q c` UNIQUE KEY (b))', tl: ['create::null::wpd2_un2'], cl: ['select::null::id', 'create::null::id', 'select::null::a', 'create::null::a', 'select::null::b', 'create::null::b'] },
  // e12: generic-name function inside a parenthesized DEFAULT (MySQL 1305 at runtime → spec only).
  { sql: 'CREATE TEMPORARY TABLE e12 (a INT DEFAULT (no_such_fn(1)))', tl: ['create::null::e12'], cl: ['select::null::a', 'create::null::a'] },
  { sql: 'CREATE TABLE e13 (a INT DEFAULT (no_such_fn(1, 2)), b INT DEFAULT (f()), c INT DEFAULT (no_such_fn(a)))', tl: ['create::null::e13'], cl: ['select::null::a', 'create::null::a', 'select::null::b', 'create::null::b', 'select::null::c', 'create::null::c'] },
  { sql: 'SELECT f(1, 2) AS g FROM t', tl: ['select::null::t'], cl: [] },
  { sql: 'SELECT no_such_fn() AS g FROM t', tl: ['select::null::t'], cl: [] },
  { sql: "SELECT f(a, 1 + 2, 'x') AS g FROM t", tl: ['select::null::t'], cl: ['select::null::a'] },
  // A COLLATE suffix lands on the generic call node, as parseSimpleCall already places it.
  { sql: 'SELECT f(a) COLLATE x FROM t', tl: ['select::null::t'], cl: ['select::null::a'] },
  // LOCALTIME() is a scalar-time function with its own reader (canonical uppercase name).
  { sql: 'SELECT localtime(6) AS g FROM t', tl: ['select::null::t'], cl: [] },
]

for (const pin of PINS) {
  test(`wpd2 default/on-update/constraint: ${pin.sql.replace(/\s+/g, ' ').slice(0, 60)}`, () => {
    assertMatchesPeggy(pin.sql)
    assertBytesMatchPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
  })
}

test('comment values store the decoded re-wrapped literal; escapes decode like literal_string', () => {
  const one = parser.astify("CREATE TABLE t (id INT) COMMENT='it''s'", opts) as { table_options: Array<{ value: string }> }
  assert.equal(one.table_options[0].value, "'it''s'")
  const two = parser.astify("CREATE TABLE t (id INT) COMMENT='a\\\\b'", opts) as { table_options: Array<{ value: string }> }
  assert.equal(two.table_options[0].value, "'a\\\\b'")
  const three = parser.astify("CREATE TABLE t (a INT COMMENT 'x\\\\ny', b INT COMMENT 'a\\qc')", opts) as {
    create_definitions: Array<{ comment?: { value: { value: string } } }>
  }
  // \\\\ keeps the two characters (escape_char "\\\\" → raw backslash-backslash); \q → single backslash.
  assert.equal(three.create_definitions[0].comment.value.value, 'x\\\\ny')
  assert.equal(three.create_definitions[1].comment.value.value, 'a\\qc')
  const oracle = peggy.astify("CREATE TABLE t (a INT COMMENT 'x\\\\ny', b INT COMMENT 'a\\qc')", opts) as {
    create_definitions: Array<{ comment?: { value: { value: string } } }>
  }
  assert.deepStrictEqual(three.create_definitions, oracle.create_definitions)
})

test('on_update nodes: canonical uppercase keywords, raw NOW text, null expr on empty parens', () => {
  const ast = parser.astify('CREATE TABLE t (a DATETIME DEFAULT NOW(3) ON UPDATE now(3), b DATETIME ON UPDATE LOCALTIME)', opts) as {
    create_definitions: Array<{ on_update?: Record<string, unknown> }>
  }
  assert.deepStrictEqual(ast.create_definitions[0].on_update, { type: 'on update', keyword: 'now', parentheses: true, expr: { type: 'expr_list', value: [{ type: 'number', value: 3 }] } })
  assert.deepStrictEqual(ast.create_definitions[1].on_update, { type: 'on update', keyword: 'LOCALTIME', parentheses: false, expr: null })
  const empty = parser.astify('CREATE TABLE t (a DATETIME ON UPDATE CURRENT_TIMESTAMP())', opts) as {
    create_definitions: Array<{ on_update?: Record<string, unknown> }>
  }
  assert.deepStrictEqual(empty.create_definitions[0].on_update, { type: 'on update', keyword: 'CURRENT_TIMESTAMP', parentheses: true, expr: null })
})

test('CONSTRAINT UNIQUE node key order matches the plain unique node', () => {
  const plain = parser.astify('CREATE TABLE t (a INT, UNIQUE KEY x (a))', opts) as { create_definitions: Array<object> }
  const named = parser.astify('CREATE TABLE t (a INT, CONSTRAINT c UNIQUE KEY x (a))', opts) as { create_definitions: [unknown, Record<string, unknown>] }
  assert.deepStrictEqual(Object.keys(plain.create_definitions[1]), ['constraint', 'definition', 'constraint_type', 'keyword', 'index_type', 'index', 'resource', 'index_options'])
  assert.deepStrictEqual(Object.keys(named.create_definitions[1]), Object.keys(plain.create_definitions[1]))
  assert.equal(named.create_definitions[1].keyword, 'constraint')
  assert.equal(named.create_definitions[1].constraint, 'c')
})

test('WP-D2 default/on-update positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify(PINS.map(pin => pin.sql))}) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); }
        catch (e) { bad.push(api + ' ' + sql.slice(0, 60) + ' (' + e.name + ' ' + (e.reason ?? '') + ')'); }
      }
    }
    if (bad.length) { console.log('NOT-NATIVE\\n' + bad.join('\\n')); process.exit(3); }
    console.log('fast-ok');
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  assert.match(out, /fast-ok/)
})

// Pinned declines (near misses):
//  - scalar_time keyword arguments other than one plain integer (the grammar takes a full expr_list);
//    MySQL rejects them (1067), Peggy accepts → spec pins through Peggy.
//  - NOW without parentheses (Peggy: `now` is a column → DEFAULT node is a column_ref; this path
//    declines so Peggy decides).
//  - LOCALTIME/LOCALTIMESTAMP/GET_FORMAT keep the function decline (non-generic node shapes).
//  - reserved words are not generic function names.
//  - CONSTRAINT before PRIMARY KEY / FOREIGN KEY / CHECK stays unmodeled.
//  - an adjacent second string after COMMENT declines (grammar literal_string concatenates).
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'CREATE TABLE t (a DATETIME DEFAULT CURRENT_TIMESTAMP(x))', reason: 'default-value' },
  { sql: 'CREATE TABLE t (a DATETIME DEFAULT CURRENT_TIMESTAMP(1, 2))', reason: 'default-value' },
  { sql: 'CREATE TABLE t (a DATETIME DEFAULT NOW)', reason: 'default-value' },
  { sql: 'CREATE TABLE t (a DATETIME DEFAULT localtime)', reason: 'default-value' },
  { sql: 'CREATE TABLE d (a DATETIME DEFAULT now, b DATETIME DEFAULT localtime)', reason: 'default-value' },
  { sql: "SELECT get_format('date', 'usa') AS g FROM t", reason: 'function' },
  { sql: "SELECT PASSWORD('abc')", reason: 'function' },
  { sql: 'CREATE TABLE t (a INT, CONSTRAINT c PRIMARY KEY (a))', reason: 'reserved-word' },
  { sql: 'CREATE TABLE t (a INT, CONSTRAINT c FOREIGN KEY (a) REFERENCES u (a))', reason: 'reserved-word' },
  { sql: 'CREATE TABLE t (a INT, CONSTRAINT c CHECK (a > 0))', reason: 'reserved-word' },
  { sql: "CREATE TABLE t (id INT) COMMENT='a' 'b'", reason: 'table-option' },
  { sql: "CREATE TABLE t (id INT COMMENT 'a' 'b')", reason: 'column-option' },
  { sql: 'CREATE TABLE t (b BLOB, KEY k (b(10) DESC))', reason: 'index-column' },
]

test('WP-D2 default/on-update near-miss forms decline to Peggy with the pinned reason', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const lines = [];
    for (const sql of ${JSON.stringify(DECLINES.map(d => d.sql))}) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); lines.push(api + ' fast'); }
        catch (e) { lines.push(api + ' ' + (e.name === 'FastOnlyTrap' ? e.reason : 'THROW:' + e.name)); }
      }
    }
    console.log(lines.join('\\n'));
  `
  const out = execFileSync(process.execPath, ['-e', script], {
    env: { ...process.env, MYSQL_FAST_ONLY_TRAP: '1', FAST_BUILD: new URL('../../../build/mysql.js', import.meta.url).pathname },
    encoding: 'utf8',
    timeout: 120000,
  })
  const lines = out.trim().split('\n')
  assert.equal(lines.length, DECLINES.length * 2)
  DECLINES.forEach((d, i) => {
    assert.equal(lines[i * 2], 'astify ' + d.reason, d.sql)
    assert.equal(lines[i * 2 + 1], 'parse ' + d.reason, d.sql)
  })
})

for (const d of DECLINES) {
  test(`wpd2 decline keeps Peggy's result or error: ${d.sql.slice(0, 52)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

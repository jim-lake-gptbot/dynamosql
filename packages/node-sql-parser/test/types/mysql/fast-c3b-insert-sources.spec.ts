import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// Task 2.2-WP-C3b B5/B6/B7/B11/B12 (insert-form, set-qualifier, function): the INSERT/REPLACE
// source and ODKU shapes the fixture sweep found.
//   B5 set_item_qualifier takes any ident as the ODKU target qualifier and keeps it as written, and
//      no assignment target adds a columnList entry (`uu.id = DEFAULT` keeps the insert entries).
//   B6 insert_value_clause's set_op_stmt alternative accepts the WITH prefix between the clause
//      list and the source (and REPLACE shares the clause); the source stops before ON DUPLICATE.
//   B7 the VALUES(col) call flag is inherited by the DML subquery operand reader (the grammar's
//      expr recurses), so an ODKU subquery can call VALUES(id).
//   B11 the INSERT ... SELECT source is a full set_op_stmt, so a bare UNION chain is read through
//      parseUnionChain with the ODKU stop; the chain's per-branch tableList merge feeds the insert
//      entry last (`[...chain, insert::t]`).
//   B12 parenthesized union operands ride the wave-2i chain engine; it ends at the input end, so a
//      tail after the source (ON DUPLICATE) keeps declining.
// MySQL 8.4 accepts every pinned positive (zz_parser_chk session 2026-12-28).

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

interface Pin {
  sql: string
  tl: string[]
  cl: string[]
}

const PINS: Pin[] = [
  { sql: 'INSERT INTO uu (id) VALUES (1) ON DUPLICATE KEY UPDATE uu.id = DEFAULT', tl: ['insert::null::uu'], cl: ['insert::uu::id'] },
  { sql: 'INSERT INTO uu (id) VALUES (1) ON DUPLICATE KEY UPDATE `uu`.`id` = DEFAULT', tl: ['insert::null::uu'], cl: ['insert::uu::id'] },
  { sql: 'INSERT INTO uu (id) VALUES (1) ON DUPLICATE KEY UPDATE uu.name = VALUES(id)', tl: ['insert::null::uu'], cl: ['select::null::id', 'insert::uu::id'] },
  { sql: 'INSERT INTO ww (id) WITH c AS (SELECT 1 a) SELECT a FROM c', tl: ['select::null::c', 'insert::null::ww'], cl: ['select::null::a', 'insert::ww::id'] },
  { sql: 'REPLACE INTO ww (id) WITH c AS (SELECT 1 a) SELECT a FROM c', tl: ['select::null::c', 'insert::null::ww'], cl: ['select::null::a', 'insert::ww::id'] },
  { sql: 'INSERT INTO ww (id) WITH c AS (SELECT 1 a) SELECT a FROM c ON DUPLICATE KEY UPDATE id = 2', tl: ['select::null::c', 'insert::null::ww'], cl: ['select::null::a', 'insert::ww::id'] },
  { sql: 'INSERT INTO ww (id) WITH c AS (SELECT id FROM uu) SELECT id FROM c UNION SELECT id FROM vv', tl: ['select::null::uu', 'select::null::c', 'select::null::vv', 'insert::null::ww'], cl: ['select::null::id', 'insert::ww::id'] },
  { sql: 'INSERT INTO uu (id) VALUES (1) ON DUPLICATE KEY UPDATE name = (SELECT k FROM vv WHERE id > VALUES(id))', tl: ['select::null::vv', 'insert::null::uu'], cl: ['select::null::k', 'select::null::id', 'insert::uu::id'] },
  { sql: 'INSERT INTO uu (id) VALUES (1) ON DUPLICATE KEY UPDATE name = VALUES(k)', tl: ['insert::null::uu'], cl: ['select::null::k', 'insert::uu::id'] },
  { sql: 'INSERT INTO uu (id) SELECT id FROM tt UNION SELECT id FROM vv', tl: ['select::null::tt', 'select::null::vv', 'insert::null::uu'], cl: ['select::null::id', 'insert::uu::id'] },
  { sql: 'INSERT INTO uu (id) SELECT id FROM tt UNION SELECT id FROM vv ON DUPLICATE KEY UPDATE id = VALUES(id)', tl: ['select::null::tt', 'select::null::vv', 'insert::null::uu'], cl: ['select::null::id', 'insert::uu::id'] },
  { sql: 'INSERT INTO uu (id) (SELECT id FROM tt) UNION ALL (SELECT id FROM vv)', tl: ['select::null::tt', 'select::null::vv', 'insert::null::uu'], cl: ['select::null::id', 'insert::uu::id'] },
  { sql: 'INSERT INTO uu (id) SELECT id FROM tt UNION ALL SELECT id FROM vv ORDER BY id LIMIT 1', tl: ['select::null::tt', 'select::null::vv', 'insert::null::uu'], cl: ['select::null::id', 'insert::uu::id'] },
  { sql: 'REPLACE INTO ww (id) SELECT id FROM tt UNION SELECT id FROM vv', tl: ['select::null::tt', 'select::null::vv', 'insert::null::ww'], cl: ['select::null::id', 'insert::ww::id'] },
]

for (const pin of PINS) {
  test(`insert source forms: ${pin.sql.slice(0, 62)}`, () => {
    assertMatchesPeggy(pin.sql)
    const p = parser.parse(pin.sql, opts) as { tableList: string[], columnList: string[] }
    assert.deepStrictEqual(p.tableList, pin.tl, pin.sql)
    assert.deepStrictEqual(p.columnList, pin.cl, pin.sql)
    const a = parser.astify(pin.sql, opts) as { tableList?: string[] }
    assert.equal(a.tableList, undefined, pin.sql)
  })
}

// The qualified target keeps its table key; a VALUES() call inside the ODKU subquery is a plain
// function node named VALUES as written.
test('qualified ODKU target and VALUES() node shapes', () => {
  const ast = parser.astify('INSERT INTO uu (id) VALUES (1) ON DUPLICATE KEY UPDATE uu.id = DEFAULT', opts) as unknown as {
    on_duplicate_update: { set: Array<{ column: string, table: string, value: { type: string, value: string } }> }
  }
  assert.deepEqual(ast.on_duplicate_update.set[0], { column: 'id', value: { type: 'origin', value: 'default' }, table: 'uu' })
  const b = parser.astify('INSERT INTO uu (id) VALUES (1) ON DUPLICATE KEY UPDATE name = (SELECT k FROM vv WHERE id > VALUES(id))', opts) as unknown as {
    on_duplicate_update: { set: Array<{ value: { ast: { where: { right: { type: string, name: { name: Array<{ value: string }> } } } } } }> }
  }
  const call = b.on_duplicate_update.set[0].value.ast.where.right
  assert.equal(call.type, 'function')
  assert.equal(call.name.name[0].value, 'VALUES')
})

test('B5-B12 positives route natively under MYSQL_FAST_ONLY_TRAP', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const bad = [];
    for (const sql of ${JSON.stringify(PINS.map(pin => pin.sql))}) {
      for (const api of ['astify', 'parse']) {
        try { p[api](sql, { database: 'MySQL' }); }
        catch (e) { bad.push(api + ' ' + sql + ' (' + e.name + ' ' + (e.reason ?? '') + ')'); }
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

// Pinned declines: the 3-part target and non-ident after the dot keep the old reasons; a lock
// clause on a union source stays at locking-position; the engine route ends at input, so a tail
// after a parenthesized source declines; a WITH source followed by VALUES keeps the select-verb
// decline; VALUES() in a SECOND operand of the same branch declines.
const DECLINES: Array<{ sql: string, reason: string }> = [
  { sql: 'INSERT INTO uu (id) VALUES (1) ON DUPLICATE KEY UPDATE uu.a.b = 1', reason: 'set-qualifier' },
  { sql: 'INSERT INTO uu (id) VALUES (1) ON DUPLICATE KEY UPDATE uu. = 1', reason: 'identifier' },
  { sql: 'INSERT INTO uu (id) SELECT id FROM tt UNION SELECT b FROM vv FOR UPDATE', reason: 'locking-position' },
  { sql: 'INSERT INTO uu (id) (SELECT id FROM tt) UNION ALL (SELECT id FROM vv) ON DUPLICATE KEY UPDATE id = 1', reason: 'trailing-token' },
  { sql: 'INSERT INTO ww (id) WITH c AS (SELECT 1 a) VALUES (1)', reason: 'not-select' },
]

test('B5-B12 near-miss forms decline to Peggy with the pinned reason', () => {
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
  test(`B5-B12 decline form keeps Peggy's result or error: ${d.sql.slice(0, 56)}`, () => {
    assertMatchesPeggy(d.sql)
  })
}

test('B5-B12 malformed forms throw Peggy errors', () => {
  assertMatchesPeggy('INSERT INTO uu (id) VALUES (1) ON DUPLICATE KEY UPDATE uu.id DEFAULT')
  assertMatchesPeggy('INSERT INTO ww (id) WITH c AS (SELECT 1 a) SELECT a FROM')
  assertMatchesPeggy('INSERT INTO uu (id) (SELECT id FROM tt) UNION ALL')
})

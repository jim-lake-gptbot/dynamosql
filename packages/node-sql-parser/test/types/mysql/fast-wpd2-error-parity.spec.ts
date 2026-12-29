import { test } from 'node:test'
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { Parser } from './parser-loader.mjs'
import { Parser as PeggyParser } from './peggy-oracle.mjs';

// WP-D2 error-parity pins. The audit's summary.rejectedIds lists EIGHT of the 39 trapped non-DML
// ids as statements Peggy itself rejects. For those, the release bundle's contract is Peggy's exact
// error (message + position) on both APIs, so the fast path MUST keep declining and let the
// fallback throw. Accepting any of them would create a parity diff, not a fix:
//  - expression/function_statement_digest_text_error.sql#4/#5/#11/#12 (scan:string): fragments of a
//    statement whose string literal spans a `;` — the corpus splitter cut them mid-literal, so each
//    fragment holds an unterminated quote. Peggy's grammar also refuses them (the corpus file is
//    the _error suite), which is why they stay on the fallback for its error text.
//  - expression/functions_error.sql#1/#2 (date-interval-argument): DATE_ADD without an INTERVAL
//    second argument is rejected by the grammar (date_interval_func_call demands the keyword), as it
//    is by MySQL; the fast decline mirrors that.
//  - expression/function_edge_cases_error.sql#8 (unexpected-token): TRIM("", "") — the trim clause
//    requires FROM or a single argument, so Peggy errors.
//  - expression/variables_error.sql#1 (set-form): the WP-D1 floor id.

const opts = { database: 'MySQL' }
const parser = new Parser()
const peggy = new PeggyParser()

function errorShape(error: unknown): { message: string | null, pos: number | null } {
  if (error === undefined) return { message: null, pos: null }
  const e = error as { message: string, location?: { start?: { offset?: number } } }
  return { message: e.message, pos: e.location?.start?.offset ?? null }
}

function assertPeggyError(sql: string): void {
  for (const api of ['astify', 'parse'] as const) {
    let fastErr: unknown
    let pegErr: unknown
    try { parser[api](sql, opts) } catch (error) { fastErr = error }
    try { peggy[api](sql, opts) } catch (error) { pegErr = error }
    assert.notEqual(fastErr, undefined, `${api} should throw for ${sql}`)
    assert.notEqual(pegErr, undefined, `oracle should throw for ${sql}`)
    assert.deepStrictEqual(errorShape(fastErr), errorShape(pegErr), `${api} ${sql}`)
  }
}

const ERROR_PARITY: Array<{ sql: string, reason: string, id: string }> = [
  { sql: "SELECT STATEMENT_DIGEST_TEXT('SELECT 1", reason: 'scan:string', id: 'expression/function_statement_digest_text_error.sql#4' },
  { sql: "SELECT 2')", reason: 'scan:string', id: 'expression/function_statement_digest_text_error.sql#5/#12' },
  { sql: "SELECT STATEMENT_DIGEST('SELECT 1", reason: 'scan:string', id: 'expression/function_statement_digest_text_error.sql#11' },
  { sql: 'SELECT DATE_ADD(NULL, NULL) AS result', reason: 'date-interval-argument', id: 'expression/functions_error.sql#1' },
  { sql: 'SELECT DATE_ADD(NOW(), NULL) AS ignore_seconds', reason: 'date-interval-argument', id: 'expression/functions_error.sql#2' },
  { sql: 'SELECT TRIM("", "") AS result', reason: 'unexpected-token', id: 'expression/function_edge_cases_error.sql#8' },
  { sql: 'SET invalid_syntax', reason: 'set-form', id: 'expression/variables_error.sql#1' },
]

for (const pin of ERROR_PARITY) {
  test(`error-parity ${pin.id} throws Peggy's error on both APIs`, () => {
    assertPeggyError(pin.sql)
  })
}

test('error-parity ids keep declining the fast route with the pinned reason', () => {
  const script = `
    const { Parser } = require(process.env.FAST_BUILD);
    const p = new Parser();
    const lines = [];
    for (const sql of ${JSON.stringify(ERROR_PARITY.map(pin => pin.sql))}) {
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
  assert.equal(lines.length, ERROR_PARITY.length * 2)
  ERROR_PARITY.forEach((pin, i) => {
    assert.equal(lines[i * 2], 'astify ' + pin.reason, pin.id)
    assert.equal(lines[i * 2 + 1], 'parse ' + pin.reason, pin.id)
  })
})

// A scanner-level sanity guard for the scan:string declines: a CLOSED string still parses and a
// doubled-quote string still decodes, so the scanner keeps its accepted behavior next to the
// fragment declines above (these mirror the fast-insert*/fast-comments* suites that must stay
// green after any tokens.ts/scanner.ts change).
const SCANNER_OK = [
  "SELECT STATEMENT_DIGEST_TEXT('SELECT 1; SELECT 2') AS d",
  'SELECT STATEMENT_DIGEST(\'SELECT 1; SELECT 2\') AS d',
  'SELECT \'it\'\'s\' AS q, \'a\\\\b\' AS bs',
  'SELECT STATEMENT_DIGEST_TEXT("SELECT 1") AS d',
]

for (const sql of SCANNER_OK) {
  test(`scan sanity: ${sql}`, () => {
    assert.equal(
      JSON.stringify(parser.astify(sql, opts)),
      JSON.stringify(peggy.astify(sql, opts)),
      sql,
    )
  })
}

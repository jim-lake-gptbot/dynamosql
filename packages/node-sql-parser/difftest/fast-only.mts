// Fast-only trap checks. With MYSQL_FAST_ONLY_TRAP set, entering the production Peggy grammar throws
// an Error named FastOnlyTrap (with .sql, .reason, .pos, .token) instead of parsing. The variable is
// read only on the Peggy fallback path, so the fast path is unchanged when it is unset.
//
// Checks:
//   (a) fallback controls: SQL the fast route declines must trap. At least one control must trap.
//   (b) positive hits: SQL the fast route accepts must not trap, through astify and parse().
//   (c) native syntax errors: a statement MySQL-style rejects must produce a normal SyntaxError with
//       location.start.line and location.column, with the trap off. The trap cannot tell these apart
//       from declines, because the fast parser has no syntax error of its own.
//
// Use assertFastOnly(sqlList, { api }) to add positive SQL lists in later batches.
import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { CANDIDATE_BUILD } from './build-candidate.mts'

const TRAP_ENV = 'MYSQL_FAST_ONLY_TRAP'
const OPT = { database: 'MySQL' }

// Known declines on the current build. If one of these becomes native, move it to another decline.
// At least one must trap, or the trap itself is broken.
export const FALLBACK_CONTROLS: readonly string[] = [
  'SELECT 1; SELECT 2',
  'SELECT a FROM t WHERE b IN (SELECT c FROM u) UNION SELECT b FROM u',
]

// Native on the current build. Each must return a result through both APIs without a trap.
export const POSITIVE_SQL: readonly string[] = [
  'SELECT a FROM t',
  'CREATE TABLE z AS SELECT a FROM t',
  'SELECT t.a FROM (SELECT 1 a UNION SELECT 2) t',
  'SELECT j.a FROM JSON_TABLE(\'[{"a":1}]\', \'$[*]\' COLUMNS (a INT PATH \'$.a\')) AS j',
  'UPDATE t JOIN u ON t.a = u.b SET t.a = 1',
]

// Statements MySQL rejects, which the fast route also declines.
export const SYNTAX_ERROR_SQL = 'SELECT FROM'

export type Api = 'astify' | 'parse'

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}

const mod = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
const parser = new mod.Parser()

export interface TrapInfo {
  sql: string
  reason: string
  pos: number | null
  token: string | null
}

export type Outcome =
  | { kind: 'ok' }
  | { kind: 'trap'; info: TrapInfo }
  | { kind: 'error'; name: string; message: string; line: number | null; column: number | null }

// Runs one statement through the chosen API with the trap set to `trap`. The env var is restored
// before returning, so each call is independent.
export function run(api: Api, sql: string, trap: boolean): Outcome {
  const prior = process.env[TRAP_ENV]
  if (trap) process.env[TRAP_ENV] = '1'
  else delete process.env[TRAP_ENV]
  try {
    if (api === 'astify') parser.astify(sql, OPT)
    else parser.parse(sql, OPT)
    return { kind: 'ok' }
  } catch (err) {
    const e = err as Error & { location?: { start?: { line?: number; column?: number } }; sql?: string; reason?: string; pos?: number | null; token?: string | null }
    if (e.name === 'FastOnlyTrap') {
      return { kind: 'trap', info: { sql: e.sql ?? sql, reason: e.reason ?? 'unknown', pos: e.pos ?? null, token: e.token ?? null } }
    }
    return {
      kind: 'error',
      name: e.name,
      message: e.message,
      line: e.location?.start?.line ?? null,
      column: e.location?.start?.column ?? null,
    }
  } finally {
    if (prior === undefined) delete process.env[TRAP_ENV]
    else process.env[TRAP_ENV] = prior
  }
}

// Every SQL in sqlList must take the fast route with the trap on. Throws on the first trap or error.
// Returns the number of checks run.
export function assertFastOnly(sqlList: readonly string[], { api }: { api: Api }): number {
  for (const sql of sqlList) {
    const outcome = run(api, sql, true)
    if (outcome.kind === 'trap') {
      assert.fail(`${api} entered Peggy (${outcome.info.reason}): ${sql}`)
    }
    if (outcome.kind === 'error') {
      assert.fail(`${api} rejected native SQL (${outcome.name}: ${outcome.message}): ${sql}`)
    }
  }
  return sqlList.length
}

let checks = 0

// (a) Controls. Every control must trap for its own reason, and at least one must trap.
{
  const trapped: TrapInfo[] = []
  for (const sql of FALLBACK_CONTROLS) {
    for (const api of ['astify', 'parse'] as const) {
      const outcome = run(api, sql, true)
      if (outcome.kind === 'trap') {
        assert.notEqual(outcome.info.reason, 'fast-accepted-on-recheck', `control reached Peggy but the fast route accepts it on recheck: ${api} ${sql}`)
        trapped.push(outcome.info)
      }
      checks += 1
    }
  }
  assert.ok(trapped.length > 0, 'no fallback control trapped; the trap is not working')
  console.log(`fast-only controls trapped: ${trapped.length} of ${FALLBACK_CONTROLS.length * 2} runs`)
}

// (b) Positive hits through both APIs.
for (const api of ['astify', 'parse'] as const) {
  checks += assertFastOnly(POSITIVE_SQL, { api })
}

// (c) Native syntax error: normal SyntaxError with location, trap off.
{
  for (const api of ['astify', 'parse'] as const) {
    const outcome = run(api, SYNTAX_ERROR_SQL, false)
    assert.equal(outcome.kind, 'error', `${api} ${SYNTAX_ERROR_SQL} should fail`)
    if (outcome.kind !== 'error') throw new Error('unreachable')
    assert.equal(outcome.name, 'SyntaxError', `${api}: expected SyntaxError, got ${outcome.name}`)
    assert.ok(outcome.line !== null && outcome.line >= 1, `${api}: missing location.start.line`)
    assert.ok(outcome.column !== null && outcome.column >= 1, `${api}: missing location.start.column`)
    checks += 3
  }
  // With the trap on, the same statement is a decline. It must not surface as a bare SyntaxError.
  const trapped = run('parse', SYNTAX_ERROR_SQL, true)
  assert.equal(trapped.kind, 'trap', 'trap mode must report the Peggy entry for SELECT FROM')
  checks += 1
}

console.log(`fast-only checks passed: ${checks}`)

// SET value and column type parity. Moved SET values (ON, OFF, DEFAULT) and column type keywords
// (UNSIGNED on small integers, DEC, NUMERIC, FIXED, DOUBLE PRECISION, REAL, INTEGER, CHARACTER,
// CHARACTER VARYING, NATIONAL CHAR, BOOL) are checked against the frozen Peggy reference.
//
// Checks:
//   (a) every SQL in ALL_SQL: candidate output (trap off) equals Peggy output through astify and
//       parse, with and without includeLocations. The compared value is inspect() of the whole
//       result, so key order and the `keyword` property on the SET array both count.
//   (b) malformed SQL: both bundles reject with the same error name, message and location.
//   (c) fast-only: every SQL in MOVED_SQL takes the fast route on the candidate (trap on, no
//       FastOnlyTrap) through both APIs.
//
// Usage: node --import tsx difftest/set-and-types.mts [--candidate <bundle.mjs>]
// Without --candidate it checks build/mysql.mjs, so difftest:b can run it unchanged.
import assert from 'node:assert/strict'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { inspect } from 'node:util'
import { candidatePath } from '../bench/select.mjs'

import { loadReference } from '../bench/select.mjs'

const Peggy = await loadReference()

const TRAP = 'MYSQL_FAST_ONLY_TRAP'
const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const OPT = { database: 'MySQL' }
const LOC_OPT = { database: 'MySQL', parseOptions: { includeLocations: true } }

type Api = 'astify' | 'parse'

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}

type Outcome =
  | { kind: 'ok'; value: string }
  | { kind: 'error'; name: string; message: string; line: number | null; column: number | null }
  | { kind: 'trap'; reason: string }

function argCandidate(): string | null {
  const i = process.argv.indexOf('--candidate')
  if (i < 0) return null
  const value = process.argv[i + 1]
  if (!value) throw new Error('usage: --candidate <bundle.mjs>')
  return path.resolve(value)
}

const candidateFile = argCandidate() ?? candidatePath()
const candidateMod = (await import(pathToFileURL(candidateFile).href)) as { Parser: new () => ParserLike }
const candidate = new candidateMod.Parser()
const reference = new Peggy() as unknown as ParserLike

// Runs one call. The trap env var is set only for the call and restored after it.
function run(parser: ParserLike, api: Api, sql: string, opt: unknown, trap: boolean): Outcome {
  const prior = process.env[TRAP]
  if (trap) process.env[TRAP] = '1'
  else delete process.env[TRAP]
  try {
    const value = api === 'astify' ? parser.astify(sql, opt) : parser.parse(sql, opt)
    return { kind: 'ok', value: inspect(value, { depth: null, breakLength: Infinity }) }
  } catch (err) {
    const e = err as Error & {
      name: string
      reason?: string
      location?: { start?: { line?: number; column?: number } }
    }
    if (e.name === 'FastOnlyTrap') return { kind: 'trap', reason: e.reason ?? 'unknown' }
    return {
      kind: 'error',
      name: e.name,
      message: e.message,
      line: e.location?.start?.line ?? null,
      column: e.location?.start?.column ?? null,
    }
  } finally {
    if (prior === undefined) delete process.env[TRAP]
    else process.env[TRAP] = prior
  }
}

// SET values. `SET invalid_syntax` is a MySQL rejection and stays declined. It is in ALL_SQL only.
const SET_SQL: readonly string[] = [
  'SET autocommit = ON',
  'SET autocommit = On',
  'SET autocommit = OFF',
  'SET autocommit = off',
  'SET autocommit = DEFAULT',
  'SET SESSION sql_mode = DEFAULT',
  'SET @@SESSION.sql_mode = DEFAULT',
  'SET time_zone = DEFAULT',
  'SET @@SESSION.time_zone = DEFAULT',
  'SET TIMESTAMP = DEFAULT',
  'SET LOCAL autocommit = ON',
  'SET @@autocommit = on',
  'SET @@session.autocommit = OFF',
  'SET SESSION autocommit = OFF',
  'SET autocommit = off, @a = 3',
  'SET @a = 4, autocommit = ON',
]

// Column type keywords in CREATE TABLE, taken from the fallback classes report.
const TYPE_SQL: readonly string[] = [
  'CREATE TEMPORARY TABLE t7 (id INT NOT NULL PRIMARY KEY, a SMALLINT UNSIGNED NOT NULL, n SMALLINT UNSIGNED NULL)',
  'CREATE TEMPORARY TABLE u7 (id INT NOT NULL PRIMARY KEY, a SMALLINT UNSIGNED NOT NULL, n SMALLINT UNSIGNED NULL)',
  'CREATE TEMPORARY TABLE t8 (id INT NOT NULL PRIMARY KEY, a TINYINT UNSIGNED NOT NULL, n TINYINT UNSIGNED NULL)',
  'CREATE TEMPORARY TABLE u8 (id INT NOT NULL PRIMARY KEY, a TINYINT UNSIGNED NOT NULL, n TINYINT UNSIGNED NULL)',
  'CREATE TEMPORARY TABLE t9 (id INT NOT NULL PRIMARY KEY, a MEDIUMINT UNSIGNED NOT NULL, n MEDIUMINT UNSIGNED NULL)',
  'CREATE TEMPORARY TABLE u9 (id INT NOT NULL PRIMARY KEY, a MEDIUMINT UNSIGNED NOT NULL, n MEDIUMINT UNSIGNED NULL)',
  'CREATE TEMPORARY TABLE ops_src (i INT NOT NULL, n INT NULL, bi BIGINT NOT NULL, si SMALLINT NULL, ti TINYINT UNSIGNED NOT NULL, d DECIMAL(10,2) NOT NULL, dn DECIMAL(8,3) NULL, f DOUBLE NOT NULL, fn FLOAT NULL, s VARCHAR(20) NOT NULL, sn VARCHAR(5) NULL, dt DATETIME(3) NOT NULL, j JSON NULL)',
  'CREATE TEMPORARY TABLE alias_num (id INT PRIMARY KEY, d1 DEC(6), d2 NUMERIC, d3 FIXED, d4 DOUBLE PRECISION, d5 REAL, i1 INTEGER)',
  'CREATE TEMPORARY TABLE alias_str (id INT PRIMARY KEY, c1 CHARACTER(3), v1 CHARACTER VARYING(4), b1 BOOL)',
  "CREATE TEMPORARY TABLE mct (\n  a TINYINT, b TINYINT UNSIGNED, c SMALLINT, d SMALLINT UNSIGNED,\n  e MEDIUMINT, f MEDIUMINT UNSIGNED, g INT, h INT UNSIGNED,\n  i BIGINT, j BIGINT UNSIGNED, k FLOAT, l DOUBLE, m BIT(5), n BIT,\n  o DECIMAL(7,3), p DECIMAL, q BINARY(4), r VARBINARY(6), s CHAR, t VARCHAR(3),\n  u DATETIME(3), v TIME, w TIMESTAMP, x ENUM('ab','c'), y SET('x','yyy'), z YEAR\n)",
  "CREATE TEMPORARY TABLE st (\n  a TINYINT, b TINYINT UNSIGNED, c SMALLINT, d SMALLINT UNSIGNED,\n  e MEDIUMINT, f MEDIUMINT UNSIGNED, g INT, h INT UNSIGNED,\n  i BIGINT, j BIGINT UNSIGNED, k FLOAT, l DOUBLE, m BIT(5), n BIT,\n  o DECIMAL(7,3), p DECIMAL, q BINARY(4), r VARBINARY(6), s CHAR, t VARCHAR(3),\n  u DATETIME(3), v TIME, w TIMESTAMP, x ENUM('ab','c'), y SET('x','yyy'), z YEAR\n)",
]

// Neighbors that already matched Peggy before this change, or that stay declined.
const NEIGHBOR_SQL: readonly string[] = [
  'SET autocommit = 1',
  'SET x = ON, y = DEFAULT',
  'SET GLOBAL sql_mode = DEFAULT',
  'SET @x = off',
  'CREATE TEMPORARY TABLE n1 (a INT UNSIGNED ZEROFILL)',
  'CREATE TEMPORARY TABLE n2 (a BIGINT UNSIGNED)',
  'CREATE TEMPORARY TABLE n3 (a DOUBLE PRECISION(10,2))',
  'CREATE TEMPORARY TABLE n5 (a NATIONAL CHAR(3))',
  'CREATE TEMPORARY TABLE n6 (a NCHAR(3))',
  'CREATE TEMPORARY TABLE n7 (a NVARCHAR(5))',
  'CREATE TEMPORARY TABLE n8 (id INT, a VARCHAR(100) AS (CONCAT(id, id)))',
  'CREATE TEMPORARY TABLE n9 (id INT, a INT COLUMN_FORMAT FIXED)',
  'CREATE TEMPORARY TABLE n10 (a INT, UNIQUE KEY (a))',
]

// Malformed forms. Both bundles must reject them with the same error.
const MALFORMED_SQL: readonly string[] = [
  'SET autocommit =',
  'SET = ON',
  'SET autocommit = ON,',
  'CREATE TEMPORARY TABLE m1 (a TINYINT UNSIGNED UNSIGNED)',
  'CREATE TEMPORARY TABLE m2 (a CHARACTER VARYING(',
  'SET invalid_syntax',
  // A user variable takes an expression, so a bare ON is rejected (MySQL 8.4: ERROR 1064).
  // OFF is not a syntax error in MySQL: it parses as a column name (ERROR 1054 on an unknown column).
  'SET @x = on',
]

// Statements the candidate must take on the fast route. Every entry is a moved form.
const MOVED_SQL: readonly string[] = [...SET_SQL.filter((s) => s !== 'SET invalid_syntax'), ...TYPE_SQL]

const ALL_SQL: readonly string[] = [...SET_SQL, 'SET invalid_syntax', ...TYPE_SQL, ...NEIGHBOR_SQL]

const APIS: readonly Api[] = ['astify', 'parse']
const OPTS: readonly unknown[] = [OPT, LOC_OPT]
let checks = 0

// (a) Output parity with Peggy, trap off.
for (const sql of ALL_SQL) {
  for (const api of APIS) {
    for (const opt of OPTS) {
      const want = run(reference, api, sql, opt, false)
      const got = run(candidate, api, sql, opt, false)
      assert.deepEqual(got, want, `${api} ${JSON.stringify(opt)} differs from Peggy: ${sql}`)
      checks += 1
    }
  }
}

// (b) Malformed forms: same rejection through both bundles, with a location.
for (const sql of MALFORMED_SQL) {
  for (const api of APIS) {
    for (const opt of OPTS) {
      const want = run(reference, api, sql, opt, false)
      const got = run(candidate, api, sql, opt, false)
      assert.equal(want.kind, 'error', `Peggy accepted malformed SQL: ${sql}`)
      assert.deepEqual(got, want, `${api} rejection differs from Peggy: ${sql}`)
      if (want.kind === 'error') {
        assert.ok(want.line !== null && want.column !== null, `missing location: ${sql}`)
      }
      checks += 1
    }
  }
}

// (c) Fast route on the candidate for every moved form, through both APIs, trap on.
for (const sql of MOVED_SQL) {
  for (const api of APIS) {
    const outcome = run(candidate, api, sql, OPT, true)
    assert.equal(outcome.kind, 'ok', `${api} fell back to Peggy or failed: ${sql} -> ${JSON.stringify(outcome)}`)
    checks += 1
  }
}

// (d) Hand-asserted corrections. Peggy writes CHARACTER VARYING for bare CHARACTER and accepts bare
// CHARACTER VARYING. MySQL 8.4 makes bare CHARACTER a char(1) and rejects bare CHARACTER VARYING
// (ERROR 1064, reported near the closing parenthesis: column 47 for this statement).
const bareCharacter = candidate.astify('CREATE TEMPORARY TABLE n11 (a CHARACTER)', OPT) as {
  create_definitions: { definition: { dataType: string } }[]
}
assert.deepEqual(bareCharacter.create_definitions[0].definition, { dataType: 'CHAR' })
checks += 1

const bareVarying = run(candidate, 'astify', 'CREATE TEMPORARY TABLE n4 (a CHARACTER VARYING)', OPT, false)
assert.equal(bareVarying.kind, 'error', 'bare CHARACTER VARYING must be rejected')
if (bareVarying.kind === 'error') {
  assert.equal(bareVarying.line, 1)
  assert.equal(bareVarying.column, 47)
}
checks += 1

console.log(`candidate: ${candidateFile}`)
console.log(`set-and-types checks passed: ${checks}`)

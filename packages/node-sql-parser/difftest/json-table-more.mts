// JSON_TABLE statements moved to the fast path in the column-type, document-expression and join
// increments. Run from the package dir: node --import tsx difftest/json-table-more.mts
//
// - Moved statements: the candidate build must match the frozen Peggy reference through astify and
//   parse, with and without locations, including tableList and columnList, and must take the fast
//   route with the trap set (fast-only.mts assertFastOnly).
// - Neighbours that still decline must reach Peggy and match it.
// - Malformed and nested forms must throw the same error name, message, line and column as Peggy.
import assert from 'node:assert/strict'
import { CANDIDATE_BUILD, BASELINE_BUILD } from './build-candidate.mts'
import { assertFastOnly, run } from './fast-only.mts'
import { pathToFileURL } from 'node:url'

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
  parseToSQL?: unknown
}
const candidate = new ((await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }).Parser()
const reference = new ((await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }).Parser()

const OPTIONS: unknown[] = [
  { database: 'mysql' },
  { database: 'mysql', parseOptions: { includeLocations: true } },
]

// Statements from json_table.sql, json_table_error.sql and join_forms.sql that now take the fast path.
const MOVED_SQL: readonly string[] = [
  // Column types (increment 1).
  "SELECT * FROM JSON_TABLE('[{\"a\":\"x\"}]', '$[*]' COLUMNS (a DECIMAL(4,1) PATH '$.a' ERROR ON ERROR)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":\"x\"}]', '$[*]' COLUMNS (a DOUBLE PATH '$.a' ERROR ON ERROR)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":-3}]', '$[*]' COLUMNS (a INT UNSIGNED PATH '$.a' ERROR ON ERROR)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":12345}]', '$[*]' COLUMNS (a DECIMAL(4,1) PATH '$.a' ERROR ON ERROR)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":1}]', '$[*]' COLUMNS (a DATE PATH '$.a' ERROR ON ERROR)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":\"x\"}]', '$[*]' COLUMNS (a DATETIME PATH '$.a' ERROR ON ERROR)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":\"x\"}]', '$[*]' COLUMNS (a TIME PATH '$.a' ERROR ON ERROR)) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":2.5,\"b\":\"2.555\",\"c\":true,\"d\":\"2024-01-02\",\"e\":\"2024-01-02 03:04:05\",\"g\":\"hi\",\"h\":1.5,\"i\":\"12:00:01\",\"f\":{\"x\":1}}]', '$[*]' COLUMNS (a INT PATH '$.a', b DECIMAL(5,2) PATH '$.b', c INT PATH '$.c', d DATE PATH '$.d', e DATETIME PATH '$.e', g TEXT PATH '$.g', h DOUBLE PATH '$.h', i TIME PATH '$.i', j CHAR(3) PATH '$.g', k BIGINT PATH '$.a', l FLOAT PATH '$.h', m TINYINT PATH '$.a', n BOOL PATH '$.c', o VARCHAR(10) PATH '$.f', p INT UNSIGNED PATH '$.a', s SMALLINT PATH '$.a')) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":\"abcdef\"},{\"a\":\"2024-13-45\"},{\"a\":\"x\"},{\"a\":{\"x\":1}},{\"a\":[1]}]', '$[*]' COLUMNS (v VARCHAR(2) PATH '$.a', d DATE PATH '$.a', f DOUBLE PATH '$.a', i INT PATH '$.a')) AS jt",
  "SELECT * FROM JSON_TABLE('[{\"a\":null},{\"a\":\"2.5\"},{\"a\":\"12\"},{\"a\":true},{\"a\":1.25},{\"a\":-3},{\"a\":300},{\"a\":99999999999}]', '$[*]' COLUMNS (i INT PATH '$.a', v VARCHAR(10) PATH '$.a', d DECIMAL(4,1) PATH '$.a', u INT UNSIGNED PATH '$.a', t TINYINT PATH '$.a', b DOUBLE PATH '$.a')) AS jt",
  // Document expressions (increment 2).
  "SELECT * FROM JSON_TABLE(NULL, '$[*]' COLUMNS (a INT PATH '$')) AS jt",
  "SELECT * FROM JSON_TABLE(JSON_ARRAY(1,2), '$[*]' COLUMNS (u INT PATH '$')) AS jt",
  "SELECT * FROM JSON_TABLE(CAST('[{\"a\":\"q\"}]' AS JSON), '$[*]' COLUMNS (a VARCHAR(4) PATH '$.a')) AS jt",
  "SELECT * FROM JSON_TABLE(@jt_doc, '$[*]' COLUMNS (a INT PATH '$.a')) AS jt",
  "SELECT * FROM JSON_TABLE(123, '$[*]' COLUMNS (a INT PATH '$')) AS jt",
  // Joins (increment 3).
  "SELECT a.v, b.w FROM JSON_TABLE('[1,2]', '$[*]' COLUMNS (v INT PATH '$')) a JOIN JSON_TABLE('[2,3]', '$[*]' COLUMNS (w INT PATH '$')) b ON a.v = b.w",
  "SELECT a.v, b.w FROM JSON_TABLE('[1,2]', '$[*]' COLUMNS (v INT PATH '$')) a LEFT JOIN JSON_TABLE('[2,3]', '$[*]' COLUMNS (w INT PATH '$')) b ON a.v = b.w ORDER BY a.v",
  "SELECT a.v, b.w FROM JSON_TABLE('[1,2]', '$[*]' COLUMNS (v INT PATH '$')) a, JSON_TABLE('[2,3]', '$[*]' COLUMNS (w INT PATH '$')) b ORDER BY a.v, b.w",
  "SELECT * FROM JSON_TABLE('[{\"id\":2}]', '$[*]' COLUMNS (id INT PATH '$.id')) jt JOIN jt_mem.t USING (id)",
  "SELECT jt.n, tb.id FROM JSON_TABLE('[1,2]', '$[*]' COLUMNS (n INT PATH '$')) AS jt JOIN tb ON tb.id = jt.n ORDER BY jt.n",
  "SELECT jt.n, tb.id FROM JSON_TABLE('[1,2]', '$[*]' COLUMNS (n INT PATH '$')) AS jt LEFT JOIN tb ON tb.id = jt.n ORDER BY jt.n",
  // Derived table with a JSON_TABLE inside (#28, moved from the declined neighbours on
  // 2026-12-30): the fast route now takes it with exact parse/astify/tableList/columnList parity
  // to the reference (agent2b probes).
  "SELECT x.v FROM (SELECT v FROM JSON_TABLE('[3,1,2]', '$[*]' COLUMNS (v INT PATH '$')) t ORDER BY v) x",
]

// Neighbours that stay on Peggy. Each is valid MySQL and each must reach Peggy and match it.
const DECLINED_SQL: readonly string[] = [
  // A JSON_TABLE joined to a table that is not the single left operand.
  "SELECT * FROM t NATURAL JOIN JSON_TABLE('[{\"a\":1}]', '$[*]' COLUMNS (a INT PATH '$.a')) jt",
  // Double-quoted document.
  "SELECT * FROM JSON_TABLE(\"[1]\", '$[*]' COLUMNS (v INT PATH '$')) AS jt",
  // Unsupported column type.
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v BIT(4) PATH '$')) AS jt",
  // Coverage (select.ts json-join-context): a derived table joined to a JSON_TABLE. MySQL 8.4 accepts it.
  "SELECT * FROM (SELECT 1 AS a) AS d JOIN JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) AS jt ON 1=1",
  // Coverage (select.ts json-comma): a table, then a JSON_TABLE after a comma. MySQL 8.4 accepts it.
  "SELECT * FROM t, JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) AS jt",
]

// Malformed and nested forms. Each must throw the same error name, message, line and column as Peggy.
const MALFORMED_SQL: readonly string[] = [
  "SELECT * FROM JSON_TABLE(NULL '$[*]' COLUMNS (a INT PATH '$')) AS jt",
  "SELECT * FROM JSON_TABLE(NULL, '$[*]' COLUMNS (a INT PATH '$') AS jt",
  "SELECT * FROM JSON_TABLE(JSON_ARRAY(1,2, '$[*]' COLUMNS (u INT PATH '$')) AS jt",
  "SELECT * FROM JSON_TABLE(CAST('[1]' AS JSON, '$[*]' COLUMNS (a INT PATH '$')) AS jt",
  "SELECT a.v FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) a JOIN ON a.v = 1",
  "SELECT a.v FROM JSON_TABLE('[1]', '$[*]' COLUMNS (v INT PATH '$')) a, JOIN t ON 1",
  // Coverage (select.ts type-size): a malformed size inside a shaped column type.
  "SELECT * FROM JSON_TABLE('[1]', '$[*]' COLUMNS (a DECIMAL(x) PATH '$')) AS jt",
]

function canonical(value: unknown): string {
  return JSON.stringify(value)
}

function attempt(fn: () => unknown): string {
  try {
    return `ok:${canonical(fn())}`
  } catch (err) {
    const e = err as Error & { location?: { start?: { line?: number; column?: number } } }
    const loc = e.location?.start
    return `err:${e.name}|${e.message.slice(0, 200)}|${loc?.line ?? 'null'}:${loc?.column ?? 'null'}`
  }
}

let checks = 0

// 1. Moved statements: fast route, then AST, tableList and columnList against Peggy.
checks += assertFastOnly(MOVED_SQL, { api: 'astify' })
checks += assertFastOnly(MOVED_SQL, { api: 'parse' })
for (const sql of MOVED_SQL) {
  for (const options of OPTIONS) {
    for (const api of ['astify', 'parse'] as const) {
      const want = attempt(() => reference[api](sql, options))
      const got = attempt(() => candidate[api](sql, options))
      assert.equal(got, want, `${api} differs from Peggy with ${canonical(options)}: ${sql}`)
      checks += 1
    }
  }
}

// 2. Neighbours: must reach Peggy. The derived-table neighbour (#28) moved to MOVED_SQL on
//    2026-12-30 after its metadata diverged no more; it now carries full parity assertions.
for (const sql of DECLINED_SQL) {
  for (const api of ['astify', 'parse'] as const) {
    const seen = run(api, sql, true)
    assert.equal(seen.kind, 'trap', `${api} neighbour was expected to decline: ${sql}`)
    checks += 1
  }
}

// 3. Malformed and nested forms: error name, message, line and column must equal Peggy's.
for (const sql of MALFORMED_SQL) {
  for (const api of ['astify', 'parse'] as const) {
    const want = attempt(() => reference[api](sql, OPTIONS[0]))
    const got = attempt(() => candidate[api](sql, OPTIONS[0]))
    assert.equal(got, want, `${api} error differs from Peggy: ${sql}`)
    checks += 1
  }
}

console.log(`json-table-more: ${checks} checks, ${MOVED_SQL.length} moved, ${DECLINED_SQL.length} declined, ${MALFORMED_SQL.length} malformed`)

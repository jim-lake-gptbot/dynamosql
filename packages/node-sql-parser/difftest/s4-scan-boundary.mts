// §4 scan-boundary parity (bench-results/ast3/section4.md): pins the observable edge classes of
// the raw-scan → fillOne boundary — demand-driven emission, the D/M resolver flag, tail/END
// positions, and the lexical-decline classes — against the frozen Peggy reference, through both
// APIs and with/without locations. The spec was introduced with the §4 Scanner-fusion trial (see
// s4-lost/; the fusion tied and was reverted, so the shipped tree changes only the tokens.ts
// codeAt memo) and remains as the permanent boundary pin for any future change at this seam:
//   - stream END events: trailing `;`, trailing plain/`#`/`--` comments, multi-statement lists
//     (declined to Peggy), the tailPos check a stripped trailing `;` rides on;
//   - optimizer hints: the verb-window comment consumed by readHints before the fill resumes the
//     scan after the hint block;
//   - lexical declines: unterminated string, `0x`/odd-length `X'..'`/bad-bit literals, `$`-ident
//     collisions, `u&''`, `/*!` version comments inside the stream (scan:comment decline);
//   - the D/M resolver bit: DIV/MOD as operators, DIV/MOD-prefixed plain identifiers, ambiguous
//     word forms, and the SET-scope / ALTER-table split exemptions;
//   - multibyte text, backtick names with spaces and non-ASCII, `_charset` introducers, doubled
//     backticks;
//   - the INSERT VALUES direct cursor: multi-row literal cells (hex, bit, multibyte) and the
//     stream seekTo/compactKeepLast resume after the hot run — the resumed fill must replay
//     identically;
//   - §5: the codeAt/nextCode exit paths of the one-slot memo — direct-SELECT exits (set-op,
//     GROUP/HAVING, LIMIT, FOR, dotted table ref), the index-hints read after a table ref, and
//     the pending ON DUPLICATE tail key (complete form fast-native, incomplete form declined).
// Positive (fast-native) forms are additionally asserted with the MYSQL_FAST_ONLY_TRAP check.
// Repeated calls on ONE parser instance must produce equal output every time (the stream keeps no
// per-scan state beyond the buffers). MySQL 8.4 verdicts were recorded from a scratch db
// (zz_s4_chk: t(a,b,c INT, j JSON, s VARCHAR(64), divid, modus, TRUE1 INT), u(b INT),
// §5 additions re-verified in zz_s5_chk with t additionally KEY i(b) and u(b INT, c INT),
// the dotted positive referencing zz_s5_chk.t itself; dropped after the run).
// `my tbl`(`col umn` INT, `カラム` VARCHAR(20)); dropped after the run): every POSITIVE statement
// is server-accepted, and PARITY lines are annotated where MySQL rejects them. Unannotated PARITY
// lines are server-accepted; there the harness still pins the candidate to the frozen Peggy
// outcome — the parser-level claim. Raw verdict list: bench-results/ast3/s4/mysql-check.json.
//
// Usage (from the package dir): node --import tsx difftest/s4-scan-boundary.mts

import assert from 'node:assert/strict'
import { pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD } from './build-candidate.mts'
import { assertFastOnly } from './fast-only.mts'

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as { Parser: new () => ParserLike }
const { Parser: RefParser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as { Parser: new () => ParserLike }

const OPTION_SETS: Array<[string, Record<string, unknown>]> = [
  ['default', { database: 'MySQL' }],
  ['locations', { database: 'MySQL', includeLocations: true }],
]

type Outcome = { ok: true, json: string } | { ok: false, name: string, message: string }
function outcome(fn: () => unknown): Outcome {
  try {
    return { ok: true, json: JSON.stringify(fn()) }
  } catch (e) {
    const err = e as { name?: string, message?: string }
    return { ok: false, name: err.name ?? 'unknown', message: String(err.message ?? e).slice(0, 200) }
  }
}

// Fast-native positives: MySQL 8.4 accepts all of these; the fast route owns them (trap-asserted).
const POSITIVE: string[] = [
  'SELECT 1',
  'SELECT 1;',
  'SELECT a FROM t WHERE a DIV 2 = 3',
  'SELECT a MOD 2 AS x FROM t',
  'SELECT divid, modus FROM t',
  'SELECT divid DIV 2, modus MOD 3 FROM t',
  'SELECT s COLLATE utf8mb4_bin = \'x\' FROM t',
  'SELECT INTERVAL 3 DAY + NOW()',
  'SELECT /*+ MAX_EXECUTION_TIME(1000) */ a FROM t',
  'SELECT a FROM t /* trailing plain comment */',
  'SELECT a FROM t # trailing hash comment',
  'SELECT a FROM t\n-- trailing dash comment',
  'SELECT @@GLOBAL.sql_mode',
  'SELECT @1 + 1',
  'SELECT \'日本語\' AS a, _utf8mb4\'Ā\' AS b FROM t',
  'SELECT `col umn` FROM `my tbl`',
  'INSERT INTO t (a, b, s) VALUES (1, 2, \'x\'), (0x1f, b\'101\', \'日本語\'), (3, 4, \'Ā\')',
  'INSERT INTO t SET a = 1, b = 2',
  'UPDATE t SET a = a DIV 2 WHERE b MOD 2 = 1',
  'UPDATE /*+ MAX_EXECUTION_TIME(1000) */ t SET a = 1 WHERE b = 2',
  'DELETE FROM t WHERE a IN (SELECT b FROM u WHERE b > 1)',
  'SELECT * FROM (SELECT a AS x FROM t WHERE 1e3 > a) d WHERE d.x <> \'2\'',
  'SELECT a FROM t WHERE a LOCK IN SHARE MODE',
  'ALTER TABLE t MODIFY a INT',
  'SET GLOBAL div_precision_increment = 2',
  'SET SESSION div_precision_increment = 4',
  'SELECT a FROM t WHERE a = b--c',
  'SELECT a FROM t ORDER BY a DIV 2, a MOD 3',
  'SELECT j->\'$.a\' FROM t',
  // §5 additions — the codeAt/nextCode exit paths the one-slot memo touched:
  'INSERT INTO t (a, b) VALUES (1, 2) ON DUPLICATE KEY UPDATE b = b + 1', // pending tail key: atOnDuplicate ON+peekCode(DUPLICATE)
  'INSERT INTO t SET a = 1, b = 2 ON DUPLICATE KEY UPDATE a = a + 1', // same tail key through the INSERT SET shape
  'SELECT a, b FROM t WHERE a = 1 UNION ALL SELECT b, c FROM u', // direct-SELECT exit on the set-op word (codeAt)
  'SELECT a FROM t GROUP BY a HAVING COUNT(*) > 1', // select-tail-code exits GROUP and HAVING
  'SELECT a FROM t ORDER BY a LIMIT 2 OFFSET 1', // select-tail exit LIMIT
  'SELECT a FROM t USE INDEX (i) WHERE b = 1', // index-hints read after the table ref (parseIndexHints codeAt)
  'SELECT a FROM t WHERE a = 1 FOR UPDATE', // select-tail exit FOR
  'SELECT a FROM zz_s5_chk.t WHERE b = 1', // dotted table-ref: parseTableRef codeAt(firstIndex + 1) === C_DOT branch
]
// Parity-only forms: the fast route and Peggy each decide their own way; candidate and reference
// MUST agree, accept or reject. MySQL verdicts are marked where the statement is an error.
const PARITY: string[] = [
  'SELECT 1; SELECT 2', // list tail: declined to Peggy; tailPos rides on the `;`
  'SELECT 1 -- trailing no newline',
  'SELECT 1 /*+ hint after 1 */',
  'SELECT 1; -- tail comment after semicolon',
  'SELECT 1 /*!40101 version tail */', // MySQL-rejected (1064)
  'SELECT 0x1g FROM t', // MySQL-rejected (1054: the scan ends the literal at `0x1` and `g` fails)
  'SELECT j->\'$.a\'->>\'$.b\' FROM t', // MySQL-rejected (1064, chained arrows); peggy reads jsonb_expr
  'SELECT `a``b` FROM (SELECT 1 AS `a``b`) z', // doubled backticks in a quoted ident
  'SELECT \'\'', // empty string literal scan
  'SELECT `a b`.`c d` FROM (SELECT 1 AS `c d`) `a b`', // spaced quoted qualifier
  'SELECT `col umn`, `カラム` FROM `my tbl`', // scan:quoted-ident decline (narrow ASCII rule) on the non-ASCII name
  'SELECT JSON_VALUE(j, \'$.a\' RETURNING CHAR) FROM t', // MySQL-accepted; typed-JSON form class
  'SELECT \'unterminated', // scan:string decline; MySQL-rejected (1064)
  'SELECT 0x FROM t', // scan:literal decline (no digits); MySQL-rejected (1054/1064)
  'SELECT X\'011\' FROM t', // scan:literal decline (odd hex length); MySQL-rejected (1064)
  'SELECT b\'012\' FROM t', // scan:literal decline (bad bit digit); MySQL-rejected (1064)
  'SELECT $a$b FROM t', // scan:dollar-ident decline; MySQL-rejected (1064)
  'SELECT $$ FROM t', // scan:dollar-ident decline; MySQL-rejected (1064)
  'SELECT u&\'x\'', // scan:unicode-string decline; MySQL-rejected (1054, column u)
  'SELECT TRUE1 FROM t', // scan:digit-split-word decline; TRUE1 is a real column (server-accepted)
  'SELECT 5 DIVMOD 3 FROM t', // resolver ambiguous-word decline; MySQL-rejected (1064)
  'SELECT a FROM t WHERE /*! broken', // unterminated block comment decline; MySQL-rejected (1064)
  // §5 addition — the pending tail key read incompletely: fast declines (on-duplicate), Peggy decides.
  'INSERT INTO t (a, b) VALUES (1, 2) ON DUPLICATE KEY b = 1', // malformed ON DUPLICATE tail (no UPDATE); MySQL-rejected (1064)
]

const candidate = new CandParser()
const reference = new RefParser()

let checks = 0
for (const [label, opt] of OPTION_SETS) {
  for (const api of ['astify', 'parse'] as const) {
    for (const sql of [...POSITIVE, ...PARITY]) {
      const a = outcome(() => candidate[api](sql, opt))
      const b = outcome(() => reference[api](sql, opt))
      assert.deepEqual(a, b, `${label} ${api} ${JSON.stringify(sql)}`)
      checks += 1
    }
  }
}

// Repeated calls on one instance must be byte-identical pass to pass (no scan state leaks).
for (const api of ['astify', 'parse'] as const) {
  for (const sql of [...POSITIVE, ...PARITY]) {
    let first: Outcome | null = null
    for (let round = 0; round < 3; round += 1) {
      const r = outcome(() => candidate[api](sql, { database: 'MySQL' }))
      if (first === null) first = r
      else assert.deepEqual(r, first, `repeat ${api} #${round + 1} ${JSON.stringify(sql)}`)
    }
    checks += 3
  }
}

// The positive forms must be fast-native: entering Peggy for any of them throws FastOnlyTrap.
assertFastOnly(POSITIVE, { api: 'astify' })
assertFastOnly(POSITIVE, { api: 'parse' })
checks += POSITIVE.length * 2

console.log(`s4-scan-boundary checks passed: ${checks} (${POSITIVE.length} positive, ${PARITY.length} parity, 2 option sets, 2 APIs, 3 repeat rounds, trap-verified positives)`)

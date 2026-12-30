// Permanent deterministic differential SQL generator for the MySQL fast parser.
//
// Composes VALID MySQL from grammar fragments (no string-cutting) in four families
// (join, substr, insert, union), plus pinned probes and meaningful malformed neighbors, and runs every
// statement through the CURRENT src/mysql-fast.ts tree (esbuild bundle wrapped with a fake Peggy
// that throws on fallback, i.e. MYSQL_FAST_ONLY_TRAP semantics) and the Peggy reference
// (bench/reference/mysql.mjs), comparing per the encode() contract from regression-cases.mts:
//   - astify route: parse.astOnly(sql, {includeLocations:false}) vs peggy astify(sql)
//     (object/array shape, KEY ORDER, undefined-vs-missing, suffix ownership, values, order).
//   - full route:   the fast parse() envelope vs peggy parse() envelope (ast + tableList + columnList).
//
// Buckets per statement:
//   parity              native + deep-equal on both routes
//   declined            fast declines (Peggy-hidden gap) — reported, never a failure
//   mismatch            fast accepted, AST/envelope diverges from Peggy        — failure
//   fast-throw          runtime exception from the fast path (never a Declined/trap) — failure
//   route-split         one route accepted, the other declined                  — failure
//   over-accept         fast accepts what Peggy rejects (malformed neighbor)    — failure
//   reuse-divergence    same good statement behaves differently right after a throwing neighbor — failure
//   native-regression   an expected-native pinned UNION metadata case declined / diverged        — failure
// Mismatch/fast-throw failures are greedily minimized by dropping optional fragments (each shrink
// step re-renders through the same family builder; the failure class must persist); minimal
// reproducers are saved with provenance and the first divergence path.
//
// Deterministic: seeded mulberry32; stable IDs `${familyTag}:${fnv1a6(sql)}`; dedup by exact SQL
// text with retained provenance. Same args => same statement set and same ID set.
//
// Modes: --smoke (DEFAULT, seconds), --full (bounded exhaustive fragment cross, thousands of
// statements). Env COMBINATIONS=full selects full too. Flags: --family join,substr,insert,union,probe
// --ids id,id (replay-only: regenerates the full index, runs just those IDs) --limit n
// --out dir --seed n --dump-sql file --dump-only.
// Debug env COMBINATIONS_FAST_BUNDLE=<mjs> compares a prebuilt fast bundle instead of bundling
// src/ (used to replay pinned IDs against the pre-fix tree); default always bundles src/mysql-fast.ts.
// Default out dir: bench-results/agentC/combinations-<timestamp>/.
// Exit 0 only when mismatch+fast-throw+over-accept+route-split+reuse-divergence+native-regression=0.
//
// Usage (from the package dir):
//   node --import tsx difftest/combinations.mts
//   node --import tsx difftest/combinations.mts --full
//   node bench/difftests.mjs --only combinations                # smoke via the runner
//   COMBINATIONS=full node bench/difftests.mjs --only combinations

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')

// ---------------------------------------------------------------- CLI

const args = process.argv.slice(2)
let mode: 'smoke' | 'full' = process.env.COMBINATIONS === 'full' ? 'full' : 'smoke'
let familyFilter: string[] | null = null
let idFilter: string[] | null = null
let limit: number | null = null
let outDir: string | null = null
let dumpSql: string | null = null
let dumpOnly = false
let seed = 0x5eed1234
for (let i = 0; i < args.length; i += 1) {
  const a = args[i]
  const val = (): string => {
    const v = args[i + 1]
    if (v === undefined) throw new Error(`${a} needs a value`)
    i += 1
    return v
  }
  if (a === '--smoke') mode = 'smoke'
  else if (a === '--full') mode = 'full'
  else if (a === '--family') familyFilter = val().split(',').filter(Boolean)
  else if (a === '--ids') idFilter = val().split(',').filter(Boolean)
  else if (a === '--limit') limit = Number(val())
  else if (a === '--out') outDir = path.resolve(val())
  else if (a === '--dump-sql') dumpSql = path.resolve(val())
  else if (a === '--dump-only') dumpOnly = true
  else if (a === '--seed') seed = Number(val()) >>> 0
  else throw new Error(`unknown argument: ${a}`)
}
if (limit !== null && !(Number.isInteger(limit) && limit > 0)) throw new Error('--limit needs a positive integer')
if (!Number.isInteger(seed)) throw new Error('--seed needs an integer')
if (familyFilter !== null) {
  const bad = familyFilter.filter((f) => !['join', 'substr', 'insert', 'union', 'probe'].includes(f))
  if (bad.length > 0) throw new Error(`--family: unknown family ${bad.join(', ')} (join, substr, insert, union, probe)`)
}

// ---------------------------------------------------------------- PRNG + stable IDs

// mulberry32: tiny deterministic PRNG, no deps.
function mulberry32(a: number): () => number {
  return () => {
    a = (a + 0x6d2b79f5) | 0
    let t = Math.imul(a ^ (a >>> 15), 1 | a)
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function fnv1a(str: string): number {
  let h = 0x811c9dc5
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i)
    h = Math.imul(h, 0x01000193)
  }
  return h >>> 0
}

// Stable ID: family tag + short hash of the canonical (exact) SQL text. `taken` guarantees
// uniqueness inside the run.
function makeId(tag: string, sql: string, taken: Set<string>): string {
  const base = fnv1a(sql).toString(16).padStart(8, '0')
  for (let n = 6; n <= 8; n += 1) {
    const id = `${tag}:${base.slice(0, n)}`
    if (!taken.has(id)) {
      taken.add(id)
      return id
    }
  }
  let salt = 1
  for (;;) {
    const id = `${tag}:${fnv1a(`${sql}#${salt}`).toString(16).slice(0, 8)}`
    if (!taken.has(id)) {
      taken.add(id)
      return id
    }
    salt += 1
  }
}

// ---------------------------------------------------------------- encode + divergence

function encode(value: any): string {
  if (value === undefined) return '"<undefined>"'
  if (value === null) return 'null'
  if (typeof value === 'number') return Object.is(value, -0) ? '{"$num":"-0"}' : `{"$num":${JSON.stringify(String(value))}}`
  if (typeof value === 'bigint') return `{"$bigint":"${value.toString()}"}`
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  if (typeof value === 'object') {
    return `{${Object.keys(value).map((key) => `${JSON.stringify(key)}:${encode(value[key])}`).join(',')}}`
  }
  return `"<${typeof value}>"`
}

function shapeOf(value: any): string {
  if (value === undefined) return 'missing'
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  return typeof value
}

// First divergence between two decoded trees under the encode() contract: key presence and key
// ORDER matter, undefined vs missing matters, array vs object matters. null when identical.
function firstDivergence(a: any, b: any, p = ''): { path: string, cand: string, peggy: string } | null {
  if (encode(a) === encode(b)) return null
  const sa = shapeOf(a)
  const sb = shapeOf(b)
  if (sa !== sb) return { path: p || '<root>', cand: sa, peggy: sb }
  if (sa === 'array') {
    if (a.length !== b.length) return { path: `${p}.length`, cand: String(a.length), peggy: String(b.length) }
    for (let i = 0; i < a.length; i += 1) {
      const d = firstDivergence(a[i], b[i], `${p}[${i}]`)
      if (d !== null) return d
    }
    return null
  }
  if (sa === 'object') {
    const ka = Object.keys(a)
    const kb = Object.keys(b)
    const n = Math.max(ka.length, kb.length)
    for (let i = 0; i < n; i += 1) {
      const fa = ka[i]
      const fb = kb[i]
      if (fa !== fb) {
        return { path: `${p}{${i}}`, cand: fa === undefined ? '<missing>' : JSON.stringify(fa), peggy: fb === undefined ? '<missing>' : JSON.stringify(fb) }
      }
      const d = firstDivergence(a[fa], b[fa], `${p}.${fa}`)
      if (d !== null) return d
    }
    return null
  }
  return { path: p || '<root>', cand: encode(a), peggy: encode(b)
  }
}

// ---------------------------------------------------------------- families
// All option values here compose statements MySQL 8.4 accepts (checked 2026-12-29 in zz_combo;
// see bench-results/agentC/RESULT.md for the verdicts). Malformed neighbors are the only
// deliberate rejects.

const COLLATION: Record<string, string> = { bin: 'utf8mb4_bin', general: 'utf8mb4_general_ci' }

interface Spec {
  fam: 'join' | 'substr' | 'insert' | 'union' | 'probe'
  opts: Record<string, string>
  sql: string
  pinned: boolean
  neighbor: boolean
  afterNeighbor: string | null
  rank: number
}

interface Dim { key: string, values: string[] }
interface FamilyDef {
  tag: Spec['fam']
  dims: Dim[]
  render: (opts: Record<string, string>) => string | null
}

// ---- join family -------------------------------------------------
// All fragments verified accepted by MySQL 8.4 (bench-results/agentC/forms*.txt, 2026-12-29).
// Validity predicates inside renderJoin mirror MySQL's own rules:
//   - LEFT/RIGHT JOIN without ON/USING is a syntax error (1064).
//   - USING(id) is ambiguous (1052) when a side exposes `id` more than once (group-on,
//     left-inside, parenthesized group on the right, derived collist that renamed id).
//   - a parenthesized join group cannot carry a table alias (1064).

const JT_TEXT = "JSON_TABLE('[{\"id\":1}]', '$[*]' COLUMNS (id INT PATH '$.id')) jt"

const JOIN_LEFT: Record<string, string> = {
  plain: 'a',
  'plain-alias': 'a p',
  'group-using': '(a JOIN b USING(id))',
  'group-on': '(a JOIN b ON a.id = b.id)',
  'left-inside': '(a LEFT JOIN b ON a.id = b.id)',
  derived: '(SELECT id FROM u) d',
  'derived-collist': '(SELECT id FROM u) d(x)',
  jt: JT_TEXT,
  double: '((a JOIN b USING(id)) JOIN c USING(id))',
}
// column ref that names a single exposed `id` on the left (or the renamed `x`).
const JOIN_LREF: Record<string, string> = {
  plain: 'a.id', 'plain-alias': 'p.id', 'group-using': 'a.id', 'group-on': 'a.id', 'left-inside': 'a.id',
  derived: 'd.id', 'derived-collist': 'd.x', jt: 'jt.id', double: 'a.id',
}
const JOIN_RIGHT: Record<string, string> = {
  plain: 'u',
  derived: '(SELECT id FROM u) y',
  'const-derived': '(SELECT 1 AS id) y',
  'group-on': '(c JOIN e ON c.id = e.id)',
  'group-using': '(c JOIN e USING(id))',
}
// inner table name visible after the right operand (for the ON clause).
const JOIN_RREF: Record<string, string> = {
  plain: 'u.id', derived: 'y.id', 'const-derived': 'y.id', 'group-on': 'e.id', 'group-using': 'e.id',
}

function renderJoin(opts: Record<string, string>): string | null {
  const { proj, left, op, right, tail } = opts
  const leftSql = JOIN_LEFT[left]
  const rightSql = JOIN_RIGHT[right]
  if (leftSql === undefined || rightSql === undefined) return null
  if (op !== 'JOIN' && op !== 'LEFT JOIN' && op !== 'RIGHT JOIN') return null
  let tailSql: string
  if (tail === 'none') tailSql = ''
  else if (tail === 'on') tailSql = ` ON ${JOIN_LREF[left]} = ${JOIN_RREF[right]}`
  else if (tail === 'using') tailSql = ' USING(id)'
  else return null
  if (op !== 'JOIN' && tail === 'none') return null
  if (tail === 'using') {
    if (left === 'group-on' || left === 'left-inside' || left === 'derived-collist') return null
    if (right === 'group-on' || right === 'group-using') return null
  }
  // MySQL 1066 "Not unique table/alias": the double-nested group already contains `c`,
  // so a right group referencing c or e is invalid there.
  if (left === 'double' && (right === 'group-on' || right === 'group-using')) return null
  let projSql: string
  if (proj === 'star') projSql = '*'
  else if (proj === 'scalar') projSql = '(SELECT id FROM z)'
  else if (proj === 'scalar-multi') projSql = `(SELECT MAX(c) FROM u WHERE u.id = ${JOIN_LREF[left]}) AS q, (SELECT id FROM z) AS q2`
  else return null
  let sql = `SELECT ${projSql} FROM ${leftSql} ${op} ${rightSql}${tailSql}`
  if (opts.njoins === '2') {
    // chain a third join with the table `c`, which must not already appear in FROM
    if (left === 'double' || right === 'group-on' || right === 'group-using') return null
    sql += ` JOIN c ON ${JOIN_LREF[left]} = c.id`
  }
  if (opts.semi === 'semi') sql += ';'
  return sql
}

const JOIN_FAMILY: FamilyDef = {
  tag: 'join',
  dims: [
    { key: 'proj', values: ['star', 'scalar', 'scalar-multi'] },
    { key: 'left', values: ['plain', 'plain-alias', 'group-using', 'group-on', 'left-inside', 'derived', 'derived-collist', 'jt', 'double'] },
    { key: 'op', values: ['JOIN', 'LEFT JOIN', 'RIGHT JOIN'] },
    { key: 'right', values: ['plain', 'derived', 'const-derived', 'group-on', 'group-using'] },
    { key: 'tail', values: ['none', 'using', 'on'] },
    { key: 'njoins', values: ['1', '2'] },
    { key: 'semi', values: ['none', 'semi'] },
  ],
  render: renderJoin,
}

// ---- substr family -------------------------------------------------

const SUBSTR_CORE: Record<string, string> = {
  col: 's',
  lit: "'abc'",
  // escaped-string literal (backslash escape), same class of input as the insert family rows
  esc: "'it\\'s'",
}

function renderSubstr(opts: Record<string, string>): string | null {
  const { func, form, depth, suffix, context, core } = opts
  if (!['SUBSTRING', 'SUBSTR', 'MID'].includes(func)) return null
  let arg = SUBSTR_CORE[core]
  if (arg === undefined) return null
  const d = Number(depth)
  if (!(d >= 1 && d <= 3)) return null
  for (let i = 1; i < d; i += 1) arg = `${func}(${arg}, 1)`
  let bare: string
  if (form === 'comma2') bare = `${func}(${arg}, 1)`
  else if (form === 'comma3') bare = `${func}(${arg}, 1, 2)`
  else if (form === 'from') bare = `${func}(${arg} FROM 2)`
  else if (form === 'fromfor') bare = `${func}(${arg} FROM 1 FOR 2)`
  else return null
  const collate = ` COLLATE ${opts.coll === 'general' ? 'utf8mb4_general_ci' : 'utf8mb4_bin'}`
  let expr: string
  if (suffix === 'none') expr = bare
  else if (suffix === 'collate') expr = bare + collate
  else if (suffix === 'as') expr = `${bare} AS v`
  else if (suffix === 'collate-as') expr = bare + collate + ' AS v'
  else return null
  let sql: string | null
  if (context === 'proj') sql = `SELECT ${expr} FROM t`
  else if (context === 'where') {
    sql = suffix === 'as' || suffix === 'collate-as' ? null : `SELECT a FROM t WHERE ${expr} = 'x'`
  } else if (context === 'grouporder') {
    // MySQL ONLY_FULL_GROUP_BY (1055): a COLLATE applied in the projection makes the
    // select-list expression differ from the GROUP BY expression. Only bare / AS suffixes.
    sql = suffix === 'collate' || suffix === 'collate-as' ? null : `SELECT ${expr} FROM t GROUP BY ${bare} ORDER BY ${bare}`
  } else if (context === 'concat') {
    sql = suffix === 'as' || suffix === 'collate-as' ? null : `SELECT CONCAT(${expr}, 'x') FROM t`
  } else return null
  if (sql !== null && opts.semi === 'semi') sql += ';'
  return sql
}

const SUBSTR_FAMILY: FamilyDef = {
  tag: 'substr',
  dims: [
    { key: 'func', values: ['SUBSTRING', 'SUBSTR', 'MID'] },
    { key: 'form', values: ['comma2', 'comma3', 'from', 'fromfor'] },
    { key: 'depth', values: ['1', '2', '3'] },
    { key: 'suffix', values: ['none', 'collate', 'as', 'collate-as'] },
    { key: 'context', values: ['proj', 'where', 'grouporder', 'concat'] },
    { key: 'core', values: ['col', 'lit', 'esc'] },
    { key: 'coll', values: ['bin', 'general'] },
    { key: 'semi', values: ['none', 'semi'] },
  ],
  render: renderSubstr,
}

// ---- insert family -------------------------------------------------
// Row content tables are keyed by target shape so every generated statement also survives
// MySQL's value checks: int targets only take int-compatible rows.
interface InsertTarget { sql: string, ar: 1 | 2, table: string, first: string, kind: 'int1' | 'int2' | 'mixed2' }
const INSERT_TARGETS: Record<string, InsertTarget> = {
  't-a': { sql: 't (a)', ar: 1, table: 't', first: 'a', kind: 'int1' },
  't-ab': { sql: 't (a,b)', ar: 2, table: 't', first: 'a', kind: 'int2' },
  't-a-s': { sql: 't (a,s)', ar: 2, table: 't', first: 'a', kind: 'mixed2' },
  'u-id': { sql: 'u (id)', ar: 1, table: 'u', first: 'id', kind: 'int1' },
  'x-id': { sql: 'x (id)', ar: 1, table: 'x', first: 'id', kind: 'int1' },
  'a-id': { sql: 'a (id)', ar: 1, table: 'a', first: 'id', kind: 'int1' },
}

const VALUES_ROWS: Record<string, Partial<Record<InsertTarget['kind'], string>>> = {
  one: { int1: '(1)', int2: '(1, 2)', mixed2: "(1, 'a')" },
  two: { int1: '(1), (2)', int2: '(1, 2), (3, 4)', mixed2: "(1, 'a'), (2, 'b')" },
  exprs: { int1: '(1 + 1)', int2: '(1 + 1, -2)', mixed2: "(ABS(-3), CONCAT('a','b'))" },
  comments: { int1: '(/* c */ 1)', int2: '(/* a */ 1, /* b */ 2)', mixed2: "(/* a */ 1, /* s */ 'a')" },
  escapes: { mixed2: "(1, 'it\\'s')" },
  strings: { mixed2: "(1, 'a''b')" },
  // double-quote inside a single-quoted string: identifier-ish payload, data-safe on s
  dq: { mixed2: "(2, 'a\"b')" },
  numerics: { int1: '(0x41)', int2: "(b'101', 0x42)", mixed2: "(0x42, _utf8mb4'a')" },
  line: { int1: '(1 -- one\n)', int2: '(1, -- two\n 2)', mixed2: "(1, -- s\n 'a')" },
}

// second UNION branch (from t) per target kind, or null when the source combo is invalid
const UNION_BRANCH2: Record<InsertTarget['kind'], string | null> = {
  int1: 'SELECT a FROM t',
  int2: 'SELECT a, b FROM t',
  mixed2: 'SELECT a, s FROM t',
}

function renderInsert(opts: Record<string, string>): string | null {
  const { verb, target, source, tail, collision, rows, unionkind } = opts
  const tg = INSERT_TARGETS[target]
  if (tg === undefined) return null
  const ar = tg.ar
  const tn = tg.table
  if (verb !== 'INSERT' && verb !== 'REPLACE') return null
  if (verb === 'REPLACE' && tail !== 'none') return null // MySQL 1064: REPLACE has no ODKU clause
  const union = unionkind === 'union-all' ? 'UNION ALL' : 'UNION'
  let sourceSql: string | null = null

  if (source === 'values' || source === 'values-subq') {
    if (collision !== 'none') return null
    if (source === 'values-subq') {
      sourceSql = ar === 1 ? 'VALUES ((SELECT 1))' : tg.kind === 'mixed2' ? "VALUES ((SELECT 1), 'a')" : 'VALUES ((SELECT 1), 2)'
    } else {
      const pick = VALUES_ROWS[rows]
      if (pick === undefined) return null
      const body = pick[tg.kind]
      if (body === undefined) return null
      sourceSql = `VALUES ${body}`
    }
  } else if (source === 'select') {
    sourceSql = ar === 1 ? 'SELECT id FROM u' : tg.kind === 'mixed2' ? 'SELECT id, c FROM u' : 'SELECT id, c FROM u'
  } else if (source === 'select-lit') {
    sourceSql = ar === 1 ? 'SELECT 1' : tg.kind === 'mixed2' ? "SELECT 1, 'a'" : 'SELECT 1, 2'
  } else if (source === 'paren-select') {
    sourceSql = ar === 1 ? '(SELECT id FROM u)' : '(SELECT id, c FROM u)'
  } else if (source === 'paren-union') {
    sourceSql = ar === 1 ? `(SELECT 1 ${union} SELECT 2)` : tg.kind === 'mixed2' ? `(SELECT 1, 'a' ${union} SELECT 2, 'b')` : `(SELECT 1, 2 ${union} SELECT 3, 4)`
  } else if (source === 'with') {
    sourceSql = ar === 1 ? 'WITH c AS (SELECT id FROM u) SELECT c.id FROM c' : 'WITH c AS (SELECT id, c AS cc FROM u) SELECT c.id, c.cc FROM c'
  } else if (source === 'union') {
    const b2 = UNION_BRANCH2[tg.kind]
    if (b2 === null) return null
    sourceSql = ar === 1 ? `SELECT id FROM u ${union} ${b2}` : `SELECT id, c FROM u ${union} ${b2}`
  } else if (source === 'union-paren') {
    const b2 = UNION_BRANCH2[tg.kind]
    if (b2 === null) return null
    sourceSql = ar === 1 ? `(SELECT id FROM u) ${union} (${b2})` : `(SELECT id, c FROM u) ${union} (${b2})`
  } else return null
  if (sourceSql === null) return null

  if (collision === 'alias-target') {
    // alias a source table to the TARGET table name (known-bug-5 shape: INSERT INTO x ... FROM a x)
    // single-table sources only (the bug-5 union shape is a pinned member)
    if (source !== 'select' && source !== 'paren-select') return null
    if (tn === 'x') {
      // bug-5 family: INSERT INTO x (...) SELECT x.id FROM a x
      sourceSql = sourceSql.replace('FROM u', 'FROM a x').replace(/\bid\b/g, 'x.id').replace(/\bc\b/g, 'x.c')
    } else if (tn === 'a') {
      sourceSql = sourceSql.replace('FROM u', 'FROM u a').replace(/\bid\b/g, 'a.id').replace(/\bc\b/g, 'a.c')
    } else {
      // target t or u: alias the u-source to the target name
      sourceSql = sourceSql.replace('FROM u', `FROM u ${tn}`).replace(/\bid\b/g, `${tn}.id`).replace(/\bc\b/g, `${tn}.c`)
    }
  } else if (collision === 'table-target') {
    // read the target table itself (aliased x); union forms get one branch only
    if (!['select', 'paren-select'].includes(source)) return null
    const cols = ar === 1 ? (tg.kind === 'int1' ? (tn === 't' ? ['a'] : ['id']) : ['id']) : tg.kind === 'mixed2' ? ['a', 's'] : ['a', 'b']
    sourceSql = ar === 1 ? (tn === 't' ? 'SELECT x.a FROM t x' : `SELECT x.${cols[0]} FROM ${tn} x`) : `SELECT ${cols.map((cn) => `x.${cn}`).join(', ')} FROM ${tn} x`
    if (source === 'paren-select') sourceSql = `(${sourceSql})`
  }

  let tailSql = ''
  if (tail === 'none') tailSql = ''
  else if (tail === 'odku-values') tailSql = ` ON DUPLICATE KEY UPDATE ${tg.first} = VALUES(${tg.first})`
  else if (tail === 'odku-const') tailSql = ` ON DUPLICATE KEY UPDATE ${tg.first} = 1`
  else if (tail === 'odku-multi') {
    if (ar < 2) return null
    tailSql = tg.kind === 'mixed2' ? " ON DUPLICATE KEY UPDATE a = VALUES(a), s = 'z'" : ' ON DUPLICATE KEY UPDATE a = VALUES(a), b = 1'
  } else return null
  return `${verb} INTO ${tg.sql} ${sourceSql}${tailSql}${opts.semi === 'semi' ? ';' : ''}`
}

const INSERT_FAMILY: FamilyDef = {
  tag: 'insert',
  dims: [
    { key: 'verb', values: ['INSERT', 'REPLACE'] },
    { key: 'target', values: ['t-a', 't-ab', 't-a-s', 'u-id', 'x-id', 'a-id'] },
    { key: 'source', values: ['values', 'select', 'select-lit', 'values-subq', 'paren-select', 'paren-union', 'with', 'union', 'union-paren'] },
    { key: 'rows', values: ['one', 'two', 'exprs', 'comments', 'escapes', 'strings', 'dq', 'numerics', 'line'] },
    { key: 'tail', values: ['none', 'odku-values', 'odku-const', 'odku-multi'] },
    { key: 'collision', values: ['none', 'alias-target', 'table-target'] },
    { key: 'unionkind', values: ['union', 'union-all'] },
    { key: 'semi', values: ['none', 'semi'] },
  ],
  render: renderInsert,
}

// ---- union family -------------------------------------------------
// Top-level UNION / UNION ALL chains, each branch a single-column SELECT verified in MySQL 8.4
// (zz_parser_chk_1b, 2026-12-30). Every branch projects exactly one INT column, so the cross is all
// type-compatible for the set operation. The scalar branches exercise the chainTableList
// encounter-order metadata bug: a scalar subquery in the select list (tables `e`/`c`) is read BEFORE
// the FROM clause and must sort ahead of the branch's derived names within its branch (and ahead of a
// later branch's names across the whole chain), e.g. `SELECT (SELECT MAX(id) FROM e) FROM a JOIN
// (SELECT id FROM c) y USING(id) UNION ALL SELECT 1` → e,c,a. The b1/b2 shapes put tables in the
// first branch, a later branch, or both (repeated names dedup keeping first encounter); the join-on
// / join-using / derived-using shapes cover JOIN ... ON and JOIN ... USING inside a branch.
const UNION_BRANCH: Record<string, string> = {
  'plain-a': 'SELECT a.id FROM a',
  'plain-c': 'SELECT c.id FROM c',
  'plain-b': 'SELECT b.id FROM b',
  'join-on': 'SELECT a.id FROM a JOIN b ON a.id = b.id',
  'join-using': 'SELECT a.id FROM a JOIN c USING(id)',
  'derived-using': 'SELECT a.id FROM a JOIN (SELECT id FROM c) y USING(id)',
  'scalar-a': 'SELECT (SELECT MAX(id) FROM e) FROM a',
  'scalar-derived': 'SELECT (SELECT MAX(id) FROM e) FROM a JOIN (SELECT id FROM c) y USING(id)',
  one: 'SELECT 1',
}

function renderUnion(opts: Record<string, string>): string | null {
  const b1 = UNION_BRANCH[opts.b1]
  const b2 = UNION_BRANCH[opts.b2]
  if (b1 === undefined || b2 === undefined) return null
  if (opts.op !== 'UNION' && opts.op !== 'UNION ALL') return null
  if (opts.semi !== 'none' && opts.semi !== 'semi') return null
  let sql = `${b1} ${opts.op} ${b2}`
  if (opts.semi === 'semi') sql += ';'
  return sql
}

const UNION_FAMILY: FamilyDef = {
  tag: 'union',
  dims: [
    { key: 'b1', values: ['plain-a', 'plain-c', 'plain-b', 'join-on', 'join-using', 'derived-using', 'scalar-a', 'scalar-derived', 'one'] },
    { key: 'b2', values: ['plain-a', 'plain-c', 'plain-b', 'join-on', 'join-using', 'derived-using', 'scalar-a', 'scalar-derived', 'one'] },
    { key: 'op', values: ['UNION', 'UNION ALL'] },
    { key: 'semi', values: ['none', 'semi'] },
  ],
  render: renderUnion,
}

// ---- pinned members ------------------------------------------------
// The five live bug cases on the current tree (TODO_STATUS / bench-results/repro-step1.mjs),
// verbatim, so their exact stable IDs land in failures.json while the bugs are open.
const PINNED_BUGS: { fam: Spec['fam'], sql: string, note: string }[] = [
  { fam: 'join', sql: 'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)', note: 'known-bug-1 (fast-throw expected)' },
  { fam: 'substr', sql: "SELECT SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin", note: 'known-bug-2 (suffix ownership mismatch expected)' },
  { fam: 'substr', sql: "SELECT SUBSTRING(SUBSTRING('abc',1),1)", note: 'known-bug-3 (nested substring)' },
  { fam: 'join', sql: 'SELECT (SELECT id FROM e) FROM a JOIN (SELECT id FROM c) y USING(id)', note: 'known-bug-4 (scalar subquery + group USING)' },
  { fam: 'insert', sql: 'INSERT INTO x (id) SELECT x.id FROM a x UNION ALL SELECT 1', note: 'known-bug-5 (insert union, target-name collision)' },
]
// TODO plan requirement 5: the two explicit probes, fixed members (not random).
const PINNED_PROBES: { sql: string, note: string }[] = [
  { sql: 'SELECT GROUPING(a) FROM t GROUP BY a WITH ROLLUP', note: 'TODO probe: GROUPING + WITH ROLLUP' },
  { sql: 'INSERT INTO t (a) (SELECT 1) ON DUPLICATE KEY UPDATE a=1', note: 'TODO probe: parenthesized SELECT + ODKU' },
]
// Statement-end boundaries and other fixed extras.
const PINNED_EXTRA: { fam: Spec['fam'], sql: string, note: string }[] = [
  { fam: 'substr', sql: "SELECT SUBSTRING(s, 1) FROM t", note: 'comma form directly at statement end' },
  { fam: 'substr', sql: "SELECT SUBSTRING(s FROM 2) FROM t", note: 'FROM form at statement end' },
  { fam: 'substr', sql: "SELECT SUBSTRING(s, 1)\nFROM t", note: 'comma form, newline before FROM' },
  { fam: 'substr', sql: "SELECT SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin AS v", note: 'FROM + COLLATE + AS' },
  { fam: 'substr', sql: "SELECT SUBSTRING(SUBSTRING(SUBSTRING('abc',1,2),1),1) AS v FROM t", note: 'depth-3 mixed forms' },
  { fam: 'join', sql: 'SELECT * FROM (a JOIN b USING(id)) JOIN u ON a.id = u.id', note: 'group USING then ON, plain right' },
  { fam: 'join', sql: 'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT id FROM u) y USING(id)', note: 'bug-1 shape with id-derived right' },
  { fam: 'join', sql: 'SELECT (SELECT id FROM z) FROM a JOIN (SELECT 1 AS id) y USING(id)', note: 'scalar projection + const-derived USING' },
  { fam: 'join', sql: 'SELECT * FROM ((a JOIN b USING(id)) JOIN c USING(id)) JOIN u ON a.id = u.id', note: 'double-nested group + ON' },
  { fam: 'join', sql: 'SELECT * FROM a JOIN (c JOIN e USING(id)) USING(id)', note: 'right group USING chained' },
  { fam: 'insert', sql: "INSERT INTO t (a,b) VALUES (1, -- two\n 2)", note: 'line comment inside VALUES row' },
  { fam: 'insert', sql: "INSERT INTO t (a) VALUES ((SELECT 1))", note: 'scalar subquery inside VALUES' },
  { fam: 'insert', sql: "INSERT INTO t (a,s) VALUES (1, 'it\\'s'), (2, 'a''b')", note: 'escaped strings, multi-row' },
  { fam: 'insert', sql: "INSERT INTO t (a) VALUES (b'101'), (0x42)", note: 'binary + hex numerics' },
  { fam: 'insert', sql: "REPLACE INTO t (a,b) SELECT id, c FROM u", note: 'REPLACE + SELECT source' },
  { fam: 'insert', sql: "INSERT INTO t (a) (SELECT id FROM u) ON DUPLICATE KEY UPDATE a = VALUES(a)", note: 'paren-select + ODKU' },
]

// Expected-native UNION metadata cases. Every one MUST stay native (accepted on both the full-parse
// and the astOnly route) AND deep-equal Peggy's tableList/columnList/ast on the current tree. A plain
// decline (or any non-parity bucket) on these is a metadata REGRESSION, not an acceptable gap, so the
// run loop records them as a `native-regression` failure. These are the minimal reproducers pinned
// into --smoke; the exact bug statement from the brief is included verbatim (with its newlines).
const PINNED_UNION_NATIVE: { fam: Spec['fam'], sql: string, note: string }[] = [
  { fam: 'union', sql: 'SELECT (SELECT MAX(id) FROM e)\nFROM a JOIN (SELECT id FROM c) y USING(id)\nUNION ALL SELECT 1', note: 'union-metadata-bug (exact repro: pre-FROM scalar e before derived c and plain a)' },
  { fam: 'union', sql: 'SELECT (SELECT MAX(id) FROM e) FROM a JOIN (SELECT id FROM c) y USING(id) UNION ALL SELECT 1', note: 'union-metadata-bug single-line (e,c,a)' },
  { fam: 'union', sql: 'SELECT (SELECT MAX(id) FROM e) FROM a JOIN (SELECT id FROM c) y USING(id) UNION ALL SELECT b.id FROM b', note: 'union-metadata-bug later-branch table (e,c,a,b)' },
  { fam: 'union', sql: 'SELECT (SELECT MAX(id) FROM e) FROM a UNION ALL SELECT c.id FROM c', note: 'pre-FROM scalar first branch, table later branch (e,a,c)' },
  { fam: 'union', sql: 'SELECT a.id FROM a JOIN (SELECT id FROM c) y USING(id) UNION ALL SELECT (SELECT MAX(id) FROM e) FROM b', note: 'pre-FROM scalar in LATER branch (c,a,e,b)' },
  { fam: 'union', sql: 'SELECT a.id FROM a UNION SELECT a.id FROM a JOIN c USING(id)', note: 'repeated table a across branches, join USING in branch (a,c)' },
]

// Meaningful malformed neighbors. All are MySQL 1064 syntax rejects (checked 2026-12-29), so a
// fast-path acceptance is a failure and a fast decline is parity with Peggy's rejection. Each has
// a paired good statement: after processing the neighbor the harness re-runs the good one on the
// SAME wrapper instance and requires the primary verdict (plan requirement 4c).
const NEIGHBORS: { fam: Spec['fam'], sql: string, after: string }[] = [
  { fam: 'join', sql: 'SELECT * FROM a JOIN b USING', after: 'SELECT * FROM a JOIN b USING(id)' },
  { fam: 'join', sql: 'SELECT * FROM (a JOIN', after: 'SELECT * FROM (a JOIN b USING(id)) JOIN u USING(id)' },
  { fam: 'join', sql: 'SELECT * FROM a JOIN ON b', after: 'SELECT * FROM a JOIN b ON a.id = b.id' },
  { fam: 'join', sql: 'SELECT * FROM ((a) JOIN b ON a.id = b.id USING(id)', after: 'SELECT * FROM a JOIN b USING(id)' },
  { fam: 'join', sql: 'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING USING(id)', after: 'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)' },
  { fam: 'substr', sql: "SELECT SUBSTRING('abc' FROM", after: "SELECT SUBSTRING('abc' FROM 1)" },
  { fam: 'substr', sql: 'SELECT SUBSTRING()', after: 'SELECT SUBSTRING(s, 1, 2) FROM t' },
  { fam: 'substr', sql: "SELECT SUBSTRING('abc' 1 2)", after: "SELECT SUBSTRING('abc', 1, 2)" },
  { fam: 'substr', sql: "SELECT SUBSTRING('abc' FROM 1 FOR)", after: "SELECT SUBSTRING('abc' FROM 1 FOR 2)" },
  { fam: 'substr', sql: "SELECT SUBSTRING('abc' AS v)", after: "SELECT SUBSTRING('abc', 1) AS v" },
  { fam: 'substr', sql: 'SELECT SUBSTRING(s FROM 1 FOR 2 COLLATE FROM t', after: 'SELECT SUBSTRING(s FROM 1 FOR 2) COLLATE utf8mb4_bin FROM t' },
  { fam: 'insert', sql: 'INSERT INTO t (a,b) VALUES (1 2)', after: 'INSERT INTO t (a,b) VALUES (1, 2)' },
  { fam: 'insert', sql: 'INSERT INTO t (a,b) VALUES (1,)', after: 'INSERT INTO t (a,b) VALUES (1, 2)' },
  { fam: 'insert', sql: 'INSERT INTO t (a) VALUES (1) FROM u', after: 'INSERT INTO t (a) SELECT 1' },
  { fam: 'insert', sql: 'INSERT INTO t (a) VALUES (1), (2', after: 'INSERT INTO t (a) VALUES (1), (2)' },
  { fam: 'insert', sql: 'INSERT INTO t (a) ON DUPLICATE KEY UPDATE a=1', after: 'INSERT INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a=1' },
  { fam: 'insert', sql: 'REPLACE INTO t (a) VALUES (1) ON DUPLICATE KEY UPDATE a=1', after: 'REPLACE INTO t (a) VALUES (1)' },
  { fam: 'insert', sql: 'INSERT INTO (a) VALUES (1)', after: 'INSERT INTO t (a) VALUES (1)' },
  { fam: 'union', sql: 'SELECT id FROM a UNION', after: 'SELECT (SELECT MAX(id) FROM e) FROM a JOIN (SELECT id FROM c) y USING(id) UNION ALL SELECT 1' },
  { fam: 'union', sql: 'SELECT id FROM a UNION ALL', after: 'SELECT (SELECT MAX(id) FROM e) FROM a JOIN (SELECT id FROM c) y USING(id) UNION ALL SELECT b.id FROM b' },
  { fam: 'union', sql: 'SELECT id FROM a UNION UNION SELECT id FROM b', after: 'SELECT (SELECT MAX(id) FROM e) FROM a UNION ALL SELECT c.id FROM c' },
  { fam: 'union', sql: 'SELECT id FROM a UNION SELECT', after: 'SELECT a.id FROM a JOIN (SELECT id FROM c) y USING(id) UNION ALL SELECT (SELECT MAX(id) FROM e) FROM b' },
  { fam: 'union', sql: 'SELECT (SELECT id FROM e) FROM a JOIN (SELECT id FROM c) y USING UNION ALL SELECT 1', after: 'SELECT a.id FROM a UNION SELECT a.id FROM a JOIN c USING(id)' },
]

const FAMILIES: FamilyDef[] = [JOIN_FAMILY, SUBSTR_FAMILY, INSERT_FAMILY, UNION_FAMILY]
const ALL_TAGS: Spec['fam'][] = ['join', 'substr', 'insert', 'union', 'probe']

function dimRank(fam: FamilyDef, opts: Record<string, string>): number {
  let r = 0
  for (const dim of fam.dims) {
    const i = dim.values.indexOf(opts[dim.key])
    if (i < 0) return Number.POSITIVE_INFINITY
    r += i
  }
  return r
}

// Deterministic full cross: nested loops over dims, filtered by render() validity predicates.
function enumerateFamily(fam: FamilyDef): Spec[] {
  const out: Spec[] = []
  const dims = fam.dims
  const idx = new Array<number>(dims.length).fill(0)
  const counts = dims.map((d) => d.values.length)
  for (;;) {
    const opts: Record<string, string> = {}
    for (let i = 0; i < dims.length; i += 1) opts[dims[i].key] = dims[i].values[idx[i]]
    const sql = fam.render(opts)
    if (sql !== null) {
      out.push({ fam: fam.tag, opts: { ...opts }, sql, pinned: false, neighbor: false, afterNeighbor: null, rank: dimRank(fam, opts) })
    }
    let k = dims.length - 1
    for (;;) {
      idx[k] += 1
      if (idx[k] < counts[k]) break
      idx[k] = 0
      k -= 1
      if (k < 0) return out
    }
  }
}

// Shrink candidates: single-step drops to any LOWER-rank value on exactly one dim, re-rendered
// through the same builder, strictly decreasing total rank.
function shrinkCandidates(fam: FamilyDef, spec: Spec): Spec[] {
  const out: Spec[] = []
  const seen = new Set<string>([spec.sql])
  for (const dim of fam.dims) {
    const cur = dim.values.indexOf(spec.opts[dim.key])
    if (cur <= 0) continue
    for (let j = 0; j < cur; j += 1) {
      const opts = { ...spec.opts, [dim.key]: dim.values[j] }
      const rank = dimRank(fam, opts)
      if (!(rank < spec.rank)) continue
      const sql = fam.render(opts)
      if (sql === null || seen.has(sql)) continue
      seen.add(sql)
      out.push({ fam: spec.fam, opts, sql, pinned: false, neighbor: false, afterNeighbor: null, rank })
    }
  }
  return out
}

// ---------------------------------------------------------------- index (dedup + IDs)

interface Entry { id: string, spec: Spec, via: { fam: string, opts: Record<string, string>, note?: string }[] }

const takenIds = new Set<string>()
const bySql = new Map<string, Entry>()
const pinnedOrder: Entry[] = []
let rawGenerated = 0

function addEntry(famTag: Spec['fam'], opts: Record<string, string>, sql: string, pinned: boolean, neighbor: boolean, afterNeighbor: string | null, note?: string): void {
  rawGenerated += 1
  const existing = bySql.get(sql)
  if (existing !== undefined) {
    existing.via.push({ fam: famTag, opts, note })
    if (pinned) {
      if (!existing.spec.pinned) {
        existing.spec.pinned = true
        pinnedOrder.push(existing)
      }
      if (neighbor) existing.spec.neighbor = true
      if (afterNeighbor !== null && existing.spec.afterNeighbor === null) existing.spec.afterNeighbor = afterNeighbor
    }
    return
  }
  const famDef = FAMILIES.find((f) => f.tag === famTag) ?? null
  const entry: Entry = {
    id: makeId(famTag, sql, takenIds),
    spec: { fam: famTag, opts: { ...opts }, sql, pinned, neighbor, afterNeighbor, rank: famDef === null ? 0 : dimRank(famDef, opts) },
    via: [{ fam: famTag, opts, note }],
  }
  bySql.set(sql, entry)
  if (pinned) pinnedOrder.push(entry)
}

// SQL texts pinned as expected-native: the run loop turns any non-parity bucket here into a hard
// `native-regression` failure, so a plain decline on these UNION metadata cases fails the matrix.
const EXPECT_NATIVE = new Set<string>()

for (const p of PINNED_BUGS) addEntry(p.fam, { pinned: p.note }, p.sql, true, false, null, p.note)
for (const p of PINNED_PROBES) addEntry('probe', { pinned: p.note }, p.sql, true, false, null, p.note)
for (const p of PINNED_EXTRA) addEntry(p.fam, { pinned: p.note }, p.sql, true, false, null, p.note)
for (const p of PINNED_UNION_NATIVE) { addEntry(p.fam, { pinned: p.note }, p.sql, true, false, null, p.note); EXPECT_NATIVE.add(p.sql) }
for (const n of NEIGHBORS) addEntry(n.fam, { neighbor: 'true' }, n.sql, true, true, n.after, 'malformed neighbor')
for (const famDef of FAMILIES) for (const s of enumerateFamily(famDef)) addEntry(famDef.tag, s.opts, s.sql, false, false, null)

const indexEntries: Entry[] = [...pinnedOrder, ...[...bySql.values()].filter((e) => !pinnedOrder.includes(e))]
const indexById = new Map(indexEntries.map((e) => [e.id, e]))

// ---------------------------------------------------------------- selection

let selected: Entry[]
if (idFilter !== null) {
  // replay-only: the index above is regenerated deterministically; run just the listed IDs.
  selected = []
  const missing: string[] = []
  for (const id of idFilter) {
    const e = indexById.get(id)
    if (e === undefined) missing.push(id)
    else if (!selected.includes(e)) selected.push(e)
  }
  if (missing.length > 0) {
    console.error(`unknown IDs (not in the full index of ${indexEntries.length} entries): ${missing.join(', ')}`)
    process.exit(2)
  }
} else {
  let pool = indexEntries
  if (familyFilter !== null) pool = pool.filter((e) => familyFilter!.includes(e.spec.fam))
  if (mode === 'smoke') {
    const rnd = mulberry32(seed)
    const targets: Record<string, number> = { join: 46, substr: 38, insert: 38, union: 16 }
    const picked: Entry[] = []
    for (const famTag of ['join', 'substr', 'insert', 'union', 'probe']) {
      const list = pool.filter((e) => e.spec.fam === famTag)
      if (list.length === 0) continue
      const pins = list.filter((e) => e.spec.pinned)
      const rest = list.filter((e) => !e.spec.pinned)
      for (let i = rest.length - 1; i > 0; i -= 1) {
        const j = Math.floor(rnd() * (i + 1))
        const tmp = rest[i]
        rest[i] = rest[j]
        rest[j] = tmp
      }
      const quota = famTag === 'probe' ? rest.length : Math.max(0, (targets[famTag] ?? 0) - pins.length)
      picked.push(...pins, ...rest.slice(0, quota))
    }
    selected = picked
  } else {
    selected = pool
  }
}
if (limit !== null) selected = selected.slice(0, limit)
const SMOKE_CAP = 165
if (mode === 'smoke' && idFilter === null && familyFilter === null && limit === null && selected.length > SMOKE_CAP) {
  selected = selected.slice(0, SMOKE_CAP)
}

if (dumpSql !== null) {
  // lines: stableId<TAB>flags<TAB>sql (real newlines escaped as \n), one statement per line.
  // flags: 'N' = intentional malformed neighbor (expected MySQL syntax reject), '' = normal.
  const lines = selected.map((e) => `${e.id}\t${e.spec.neighbor ? 'N' : ''}\t${e.spec.sql.replace(/\n/g, '\\n')}`)
  fs.mkdirSync(path.dirname(dumpSql), { recursive: true })
  fs.writeFileSync(dumpSql, `${lines.join('\n')}\n`)
  console.log(`dumped ${lines.length} statements to ${dumpSql}`)
}
if (dumpOnly) process.exit(0)

// ---------------------------------------------------------------- harness (lazy: after dump)

const { BASELINE_BUILD, buildFastBundle } = await import('./build-candidate.mts')

process.env.MYSQL_FAST_ONLY_TRAP = '1'
const CAND_OPTS = { includeLocations: false }
const PARSE_OPTS = { database: 'mysql', trimQuery: false }

// Debug-only: COMBINATIONS_FAST_BUNDLE points at a prebuilt fast bundle to compare INSTEAD of the
// current tree (used to prove failure-capture against the pre-fix source). Default: fresh bundle.
const fastBundle = process.env.COMBINATIONS_FAST_BUNDLE
  ? path.resolve(process.env.COMBINATIONS_FAST_BUNDLE)
  : await buildFastBundle()
const fastMod = (await import(fastBundle)) as {
  default: (peggyParse: (input: string, opts?: unknown) => unknown) => {
    (sql: string, opts?: unknown): unknown
    astOnly(sql: string, opts?: unknown): unknown
  }
}
// Fake Peggy: the trap-armed wrapper throws FastOnlyTrap on every fallback and never calls this.
// If it IS reached, the wrapper wiring let raw Peggy run inside the fast bundle — a fast-throw.
const fast = fastMod.default((input: string) => {
  throw new Error(`harness-peggy-reached: ${String(input).slice(0, 60)}`)
})
const { Parser: RefParser } = (await import(BASELINE_BUILD)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): unknown, astify(sql: string, opts?: unknown): unknown }
}
const ref = new RefParser()

const startedAt = Date.now()
const wallSeconds = () => (Date.now() - startedAt) / 1000

// ---------------------------------------------------------------- classification

type RouteStatus = 'accepted' | 'declined' | 'throw'

interface RouteRun {
  status: RouteStatus
  reason?: string
  reasonPos?: number | null
  errorName?: string
  errorText?: string
}

interface CompareResult {
  bucket: string
  sql: string
  peggyOk: boolean
  peggyError?: { name: string, message: string, line: number | null, column: number | null }
  full: RouteRun
  ast: RouteRun
  divergences: ({ route: string } & { path: string, cand: string, peggy: string })[]
}

function runFastRoute(fn: () => unknown): { run: RouteRun, value?: unknown } {
  try {
    return { run: { status: 'accepted' }, value: fn() }
  } catch (err) {
    const e = err as Error & { name?: string, reason?: string, pos?: number | null }
    if (e && e.name === 'FastOnlyTrap') {
      return { run: { status: 'declined', reason: e.reason ?? 'unknown', reasonPos: e.pos ?? null } }
    }
    const msg = e && e.message ? String(e.message) : String(err)
    const stack = e && typeof e.stack === 'string' ? e.stack.split('\n').slice(1, 3).map((l) => l.trim()).join(' | ') : ''
    return { run: { status: 'throw', errorName: e && e.name ? e.name : 'Error', errorText: `${msg}${stack ? ` @ ${stack}` : ''}` } }
  }
}

function classify(sql: string): CompareResult {
  const fullRun = runFastRoute(() => fast(sql, CAND_OPTS))
  const astRun = runFastRoute(() => fast.astOnly(sql, CAND_OPTS))
  const res: CompareResult = { bucket: '', sql, peggyOk: false, full: fullRun.run, ast: astRun.run, divergences: [] }
  let pgEnv: unknown
  let pgAst: unknown
  try {
    pgEnv = ref.parse(sql, PARSE_OPTS)
    pgAst = ref.astify(sql, PARSE_OPTS)
    res.peggyOk = true
  } catch (err) {
    const e = err as Error & { location?: { start?: { line?: number, column?: number } } }
    res.peggyError = {
      name: e && e.name ? e.name : 'Error',
      message: e && e.message ? String(e.message).split('\n')[0].slice(0, 200) : String(err),
      line: e?.location?.start?.line ?? null,
      column: e?.location?.start?.column ?? null,
    }
  }
  const bothDeclined = fullRun.run.status === 'declined' && astRun.run.status === 'declined'
  const anyThrow = fullRun.run.status === 'throw' || astRun.run.status === 'throw'
  const bothAccepted = fullRun.run.status === 'accepted' && astRun.run.status === 'accepted'
  if (anyThrow) {
    res.bucket = 'fast-throw'
    return res
  }
  if (!res.peggyOk) {
    res.bucket = bothDeclined ? 'consistent-decline' : 'over-accept'
    return res
  }
  if (bothDeclined) {
    res.bucket = 'declined'
    return res
  }
  if (!bothAccepted) {
    res.bucket = 'route-split'
    return res
  }
  const dAst = firstDivergence(astRun.value, pgAst, '<ast>')
  if (dAst !== null) res.divergences.push({ route: 'astify', ...dAst })
  const dEnv = firstDivergence(fullRun.value, pgEnv, '<envelope>')
  if (dEnv !== null) res.divergences.push({ route: 'full', ...dEnv })
  // fast internal consistency: the two routes must agree with each other too
  const envAst = (fullRun.value as { ast?: unknown })?.ast
  const dSelf = firstDivergence(envAst, astRun.value, '<full.ast vs astOnly>')
  if (dSelf !== null) res.divergences.push({ route: 'internal', ...dSelf })
  res.bucket = res.divergences.length === 0 ? 'parity' : 'mismatch'
  return res
}

// ---------------------------------------------------------------- run

const tally: Record<string, number> = {}
const perFamily: Record<string, Record<string, number>> = {}
const declineReasons: Record<string, number> = {}
const results = new Map<string, CompareResult>()
const failures: Record<string, unknown> = {}
const freshReplay = new Map<string, CompareResult>()
let processed = 0
let reused = 0
let reuseProblems = 0
let minimizeParses = 0
const MINIMIZE_PARSE_BUDGET = 20000

function bump(scope: Record<string, number>, key: string): void {
  scope[key] = (scope[key] ?? 0) + 1
}

function classifyCached(sql: string): CompareResult {
  const hit = results.get(sql)
  if (hit !== undefined) return hit
  const r = classify(sql)
  results.set(sql, r)
  return r
}

const FAILURE_CLASSES = new Set(['mismatch', 'fast-throw', 'over-accept', 'route-split', 'reuse-divergence', 'native-regression'])

function failureRecord(entry: Entry, r: CompareResult, minimized: boolean, originalId?: string): Record<string, unknown> {
  const div = r.divergences[0]
  const rec: Record<string, unknown> = {
    id: entry.id,
    family: entry.spec.fam,
    sql: entry.spec.sql,
    class: r.bucket,
    minimized,
    provenance: entry.via,
    pinned: entry.spec.pinned,
    neighbor: entry.spec.neighbor,
    peggy: r.peggyOk ? 'accepted' : r.peggyError,
    fullRoute: r.full,
    astRoute: r.ast,
    firstDivergence: div === undefined ? null : div,
    allDivergences: r.divergences,
  }
  if (originalId !== undefined) rec.originalId = originalId
  return rec
}

function tryMinimize(entry: Entry, r: CompareResult): { spec: Spec, result: CompareResult } | null {
  const want = r.bucket
  const famDef = FAMILIES.find((f) => f.tag === entry.spec.fam)
  if (famDef === undefined || !FAILURE_CLASSES.has(want)) return null
  if (!Number.isFinite(entry.spec.rank)) return null // pinned entry: no fragment structure to shrink
  let curSpec = entry.spec
  let curResult = r
  const visited = new Set<string>([curSpec.sql])
  for (;;) {
    let changed = false
    if (minimizeParses >= MINIMIZE_PARSE_BUDGET) break
    const cands = shrinkCandidates(famDef, curSpec)
    cands.sort((a, b) => a.rank - b.rank || (a.sql < b.sql ? -1 : a.sql > b.sql ? 1 : 0))
    for (const cand of cands) {
      if (visited.has(cand.sql)) continue
      if (minimizeParses >= MINIMIZE_PARSE_BUDGET) break
      minimizeParses += 1
      const cr = classifyCached(cand.sql)
      visited.add(cand.sql)
      if (cr.bucket === want) {
        curSpec = cand
        curResult = cr
        changed = true
        break
      }
    }
    if (!changed) break
  }
  return curSpec.sql === entry.spec.sql ? null : { spec: curSpec, result: curResult }
}

for (const entry of selected) {
  const r = classifyCached(entry.spec.sql)
  processed += 1
  bump(tally, r.bucket)
  perFamily[entry.spec.fam] = perFamily[entry.spec.fam] ?? {}
  bump(perFamily[entry.spec.fam], r.bucket)
  // Expected-native UNION metadata cases must stay native AND deep-equal Peggy. A plain decline
  // (or any non-parity bucket) is a metadata regression, not a tolerated gap: count it as a failure.
  if (EXPECT_NATIVE.has(entry.spec.sql) && r.bucket !== 'parity') {
    bump(tally, 'native-regression')
    bump(perFamily[entry.spec.fam], 'native-regression')
    failures[`native:${entry.id}`] = {
      id: `native:${entry.id}`,
      family: entry.spec.fam,
      sql: entry.spec.sql,
      class: 'native-regression',
      expected: 'parity (native on both routes + deep-equal peggy)',
      got: r.bucket,
      provenance: entry.via,
      pinned: true,
      peggy: r.peggyOk ? 'accepted' : r.peggyError,
      fullRoute: r.full,
      astRoute: r.ast,
      firstDivergence: r.divergences[0] ?? null,
      allDivergences: r.divergences,
    }
  }
  if (r.full.reason !== undefined) bump(declineReasons, entry.spec.neighbor ? `neighbor:${r.full.reason}` : r.full.reason)
  if (FAILURE_CLASSES.has(r.bucket)) {
    const rec = failureRecord(entry, r, false)
    const min = tryMinimize(entry, r)
    if (min !== null) {
      const minEntry: Entry = {
        id: bySql.get(min.spec.sql)?.id ?? makeId(entry.spec.fam, min.spec.sql, takenIds),
        spec: min.spec,
        via: [{ fam: entry.spec.fam, opts: min.spec.opts, note: `minimized from ${entry.id}` }],
      }
      rec.minimal = { id: minEntry.id, sql: minEntry.spec.sql }
      if (bySql.get(min.spec.sql) === undefined) {
        failures[minEntry.id] = failureRecord(minEntry, min.result, true, entry.id)
      }
    }
    failures[entry.id] = rec
  }
  // reuse-after-failure: after a malformed (throwing/declining) neighbor, re-run the paired good
  // statement on the SAME wrapper instance and require its primary verdict.
  if (entry.spec.neighbor && entry.spec.afterNeighbor !== null) {
    const fresh = classify(entry.spec.afterNeighbor)
    reused += 1
    const primary = results.get(entry.spec.afterNeighbor)
    if (primary !== undefined) {
      if (primary.bucket !== fresh.bucket) {
        reuseProblems += 1
        bump(tally, 'reuse-divergence')
        failures[`reuse:${entry.id}`] = {
          id: `reuse:${entry.id}`,
          family: entry.spec.fam,
          sql: entry.spec.afterNeighbor,
          class: 'reuse-divergence',
          provenance: [{ fam: entry.spec.fam, opts: {}, note: `ran after neighbor ${entry.id}` }],
          afterNeighbor: entry.spec.sql,
          primaryBucket: primary.bucket,
          freshBucket: fresh.bucket,
          fresh,
        }
      }
    } else {
      freshReplay.set(entry.spec.afterNeighbor, fresh)
    }
  }
  // if a replayed-after-neighbor statement is seen here as primary, compare against the replay
  const replay = freshReplay.get(entry.spec.sql)
  if (replay !== undefined) {
    freshReplay.delete(entry.spec.sql)
    if (replay.bucket !== r.bucket) {
      reuseProblems += 1
      bump(tally, 'reuse-divergence')
      failures[`reuse-replay:${entry.id}`] = {
        id: `reuse-replay:${entry.id}`,
        family: entry.spec.fam,
        sql: entry.spec.sql,
        class: 'reuse-divergence',
        provenance: [{ fam: entry.spec.fam, opts: {}, note: 'primary after neighbor replay' }],
        primaryBucket: r.bucket,
        replayBucket: replay.bucket,
      }
    }
  }
  if (processed % 500 === 0) console.log(`  ${processed}/${selected.length} statements, ${wallSeconds().toFixed(1)}s`)
}

// ---------------------------------------------------------------- known-bug catch report

const REQUIRED_KNOWN = [
  { name: 'bug1-group-join-derived-using', sql: 'SELECT * FROM (a JOIN b USING(id)) JOIN (SELECT 1 AS id) y USING(id)', expect: 'fast-throw' },
  { name: 'bug2-substring-from-collate', sql: "SELECT SUBSTRING('abc' FROM 1) COLLATE utf8mb4_bin", expect: 'mismatch' },
]
const knownCatch: Record<string, { id: string | null, class: string | null, caught: boolean, expected: string }> = {}
for (const req of REQUIRED_KNOWN) {
  const e = bySql.get(req.sql)
  const got = results.get(req.sql)
  knownCatch[req.name] = {
    id: e?.id ?? null,
    class: got?.bucket ?? 'not-run',
    caught: got?.bucket === req.expect,
    expected: req.expect,
  }
}

// ---------------------------------------------------------------- output

const out = outDir ?? path.join(PKG_DIR, 'bench-results', 'agentC', `combinations-${new Date().toISOString().replace(/[:.]/g, '-')}`)
fs.mkdirSync(out, { recursive: true })

const failureTotal = Object.entries(tally).filter(([k]) => FAILURE_CLASSES.has(k)).reduce((s, [, v]) => s + v, 0)
const summary = {
  generatedAt: new Date().toISOString(),
  mode,
  seed,
  args: process.argv.slice(2),
  indexStats: { rawGenerated, unique: indexEntries.length, deduped: rawGenerated - indexEntries.length },
  selected: selected.length,
  processed,
  buckets: tally,
  byFamily: perFamily,
  declineReasons,
  reuse: { checks: reused, problems: reuseProblems },
  minimizeParses,
  knownBugCatch: knownCatch,
  failureIds: Object.keys(failures),
  wallSeconds: wallSeconds(),
  exit: failureTotal === 0 ? 0 : 1,
}
fs.writeFileSync(path.join(out, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
fs.writeFileSync(path.join(out, 'failures.json'), `${JSON.stringify(failures, null, 2)}\n`)
fs.writeFileSync(path.join(out, 'ids.txt'), `${indexEntries.map((e) => `${e.id}\t${e.spec.sql.replace(/\n/g, '\\n')}`).join('\n')}\n`)
// per-statement record incl. rejection parity detail: Peggy error class/position vs the fast
// decline reason/position (message text need not match; positions are reported).
const resultLines = selected
  .filter((e) => results.has(e.spec.sql))
  .map((e) => {
    const r = results.get(e.spec.sql)!
    return JSON.stringify({
      id: e.id,
      fam: e.spec.fam,
      pinned: e.spec.pinned,
      bucket: r.bucket,
      reason: r.full.reason ?? null,
      rejectPos: r.full.reasonPos ?? null,
      peggyErr: r.peggyOk ? null : { name: r.peggyError?.name, line: r.peggyError?.line, column: r.peggyError?.column },
      div: r.divergences.length > 0 ? r.divergences[0] : null,
    })
  })
fs.writeFileSync(path.join(out, 'results.jsonl'), `${resultLines.join('\n')}\n`)

console.log('')
console.log(`combinations differential generator  mode=${mode} seed=${seed} processed=${processed} unique-index=${indexEntries.length} wall=${wallSeconds().toFixed(1)}s`)
for (const famTag of ALL_TAGS) {
  const fb = perFamily[famTag] ?? {}
  console.log(`  ${famTag.padEnd(8)} ${Object.entries(fb).map(([k, v]) => `${k}=${v}`).join(' ')}`)
}
console.log(`  totals   ${Object.entries(tally).map(([k, v]) => `${k}=${v}`).join(' ')}`)
console.log(`  declines ${Object.entries(declineReasons).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([k, v]) => `${k}=${v}`).join(' ')}`)
console.log(`  reuse checks ${reused}, problems ${reuseProblems}; shrink parses ${minimizeParses}; failure records ${Object.keys(failures).length}`)
for (const [name, info] of Object.entries(knownCatch)) {
  console.log(`  known-bug ${name}: ${info.caught ? 'CAUGHT' : `NOT CAUGHT (class=${info.class})`} id=${info.id}`)
}
console.log(`  out ${out}`)
console.log(`  exit ${summary.exit} (failures=${failureTotal}; declines are reported, never failed)`)
process.exit(summary.exit)

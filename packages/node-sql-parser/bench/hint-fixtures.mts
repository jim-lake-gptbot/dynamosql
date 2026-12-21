// Shared hint fixture pairs for bench/hint-placements.mts and bench/hint-overhead.mts.
//
// Pairs come from two sources:
//   generated  every query-block verb in test/types/mysql/*.sql (statement split as in
//              all-sql-test.spec.ts). The hinted form inserts ` /*+ QB_NAME(q_<n>) */` right after the
//              verb, where n is the verb's one-based position among the statement's verbs.
//   prehinted  a verb that already has a hint comment directly after it. The hinted form is the
//              fixture text as written; the plain control is the fixture with its hint comments
//              removed.
//   extra      hand-written statements: CTE shapes, UNION, INSERT ... SELECT, EXPLAIN, DML subqueries,
//              a parameterized JOIN_PREFIX join, writes and short or adjacent forms.
//
// Every plain control contains no hint comments. Edits are made only at token boundaries found by
// tokenize(), which skips strings, backtick identifiers and all comment kinds.
//
// Stable ID: `<file>#<stmtIndex>@<ownerPath>:<offset>` for generated and prehinted pairs, where
// ownerPath is `root` (statement verb), `explain` (EXPLAIN child) or `block.<n>` (n-th verb of the
// statement, counted from 1 in source order, for nested SELECT, UNION branches, CTE bodies and DML
// subqueries), and offset is the insertion point in the plain text (generated) or the start of the
// existing hint (prehinted). Extras use `extra:<name>`.

import { createHash } from 'node:crypto'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { FIXTURE_DIR, splitFixture } from './fixture-manifest.mjs'

export type PairKind = 'generated' | 'prehinted' | 'extra'

// Expected optimizer_hints on one AST node. `path` is the dot path from the statement node
// (the first element when the statement is a list). `undefined` means the node is not located and
// the checker requires exactly one owner in the hinted AST carrying exactly `hints`.
export interface ExpectedOwner {
  path?: string
  hints: unknown[]
}

export interface HintPair {
  id: string
  file: string
  stmtIndex: number
  kind: PairKind
  // Set on generated pairs only. `compact` inserts ` /*+ QB_NAME(q_N) */`, `padded` inserts
  // ` /*+ QB_NAME( q_N) */` at the same offset with the same expected owner.
  variant?: 'compact' | 'padded'
  ownerPath: string
  offset: number
  plain: string
  hinted: string
  // Undefined for prehinted pairs: their expected owners come from the Peggy reference build.
  owners?: ExpectedOwner[]
}

export type PairVariant = 'compact' | 'padded' | 'prehinted' | 'extra'

// Reporting class of a pair. Generated pairs split into compact and padded variants.
export function pairVariant(p: HintPair): PairVariant {
  if (p.kind === 'generated') return p.variant === 'padded' ? 'padded' : 'compact'
  return p.kind
}

export type Token = {
  kind: 'ws' | 'comment' | 'hint' | 'version' | 'string' | 'ident' | 'word' | 'number' | 'punct'
  start: number
  end: number
  text: string
}

const WS = /\s/
const WORD_START = /[A-Za-z_$]/
const WORD_PART = /[A-Za-z0-9_$]/
const DIGIT = /[0-9]/

// Splits SQL into tokens. Comments are single tokens (hint `/*+`, version `/*!`, or ordinary), so
// callers can see them without looking inside them. A hint ends at the first `*/`, even inside quotes,
// which matches the server rule.
export function tokenize(sql: string): Token[] {
  const out: Token[] = []
  const n = sql.length
  let i = 0
  const push = (kind: Token['kind'], start: number, end: number): void => {
    out.push({ kind, start, end, text: sql.slice(start, end) })
  }
  while (i < n) {
    const c = sql[i]
    if (WS.test(c)) {
      let j = i
      while (j < n && WS.test(sql[j])) j++
      push('ws', i, j)
      i = j
    } else if (c === '/' && sql[i + 1] === '*') {
      const close = sql.indexOf('*/', i + 2)
      if (close < 0) throw new Error(`unterminated comment at offset ${i}`)
      const kind = sql[i + 2] === '+' ? 'hint' : sql[i + 2] === '!' ? 'version' : 'comment'
      push(kind, i, close + 2)
      i = close + 2
    } else if ((c === '-' && sql[i + 1] === '-' && (i + 2 >= n || WS.test(sql[i + 2]))) || c === '#') {
      let j = i
      while (j < n && sql[j] !== '\n') j++
      push('comment', i, j)
      i = j
    } else if (c === "'" || c === '"') {
      let j = i + 1
      for (;;) {
        if (j >= n) throw new Error(`unterminated string at offset ${i}`)
        if (sql[j] === '\\') j += 2
        else if (sql[j] === c && sql[j + 1] === c) j += 2
        else if (sql[j] === c) break
        else j++
      }
      push('string', i, j + 1)
      i = j + 1
    } else if (c === '`') {
      let j = i + 1
      for (;;) {
        if (j >= n) throw new Error(`unterminated identifier at offset ${i}`)
        if (sql[j] === '`' && sql[j + 1] === '`') j += 2
        else if (sql[j] === '`') break
        else j++
      }
      push('ident', i, j + 1)
      i = j + 1
    } else if (WORD_START.test(c)) {
      let j = i + 1
      while (j < n && WORD_PART.test(sql[j])) j++
      push('word', i, j)
      i = j
    } else if (DIGIT.test(c)) {
      let j = i + 1
      while (j < n && /[0-9.]/.test(sql[j])) j++
      push('number', i, j)
      i = j
    } else {
      push('punct', i, i + 1)
      i += 1
    }
  }
  return out
}

const VERBS = new Set(['select', 'insert', 'replace', 'update', 'delete'])
const EXPLAIN_WORDS = new Set(['explain', 'describe', 'desc'])
const SKIP = new Set<Token['kind']>(['ws', 'comment', 'hint', 'version'])

export interface Verb {
  ownerPath: string
  ordinal: number // one-based position among the statement's verbs, in source order
  pos: number // end offset of the verb keyword
  hintAfter?: Token // the hint comment that follows the verb, if any
}

// Finds query-block verbs. The statement verb opens a block when it is the first word. A statement
// that starts with EXPLAIN/DESCRIBE/DESC has its child verb as the `explain` block. Any other SELECT
// is a nested block (sub-select, UNION branch, CTE body, INSERT ... SELECT, DML subquery). Other
// INSERT/UPDATE/DELETE/REPLACE words are not verbs: they are clause keywords such as
// ON DUPLICATE KEY UPDATE, FOR UPDATE, or the REPLACE() function.
export function verbs(sql: string): Verb[] {
  const all = tokenize(sql)
  const sig = all.filter((t) => !SKIP.has(t.kind))
  const found: { tok: Token; ownerPath: string; sigIndex: number }[] = []
  if (sig.length === 0) return []
  // GRANT and REVOKE name privileges with SELECT, INSERT and so on. Those words are not query blocks.
  if (sig[0].kind === 'word' && /^(grant|revoke)$/i.test(sig[0].text)) return []

  let explainChild = -1
  if (sig[0].kind === 'word' && EXPLAIN_WORDS.has(sig[0].text.toLowerCase())) {
    for (let j = 1; j < sig.length; j++) {
      if (sig[j].kind === 'word' && VERBS.has(sig[j].text.toLowerCase())) {
        explainChild = j
        break
      }
    }
  }

  sig.forEach((t, j) => {
    if (t.kind !== 'word') return
    const word = t.text.toLowerCase()
    if (j === 0 && VERBS.has(word)) found.push({ tok: t, ownerPath: 'root', sigIndex: j })
    else if (j === explainChild) found.push({ tok: t, ownerPath: 'explain', sigIndex: j })
    else if (word === 'select') found.push({ tok: t, ownerPath: 'block', sigIndex: j })
  })

  // Keep source order, number every verb, and name nested blocks by their ordinal.
  found.sort((a, b) => a.tok.start - b.tok.start)
  return found.map((f, k) => {
    const idx = all.indexOf(f.tok)
    let hintAfter: Token | undefined
    for (let m = idx + 1; m < all.length; m++) {
      if (all[m].kind === 'ws') continue
      if (all[m].kind === 'hint') hintAfter = all[m]
      break
    }
    const ordinal = k + 1
    const ownerPath = f.ownerPath === 'block' ? `block.${ordinal}` : f.ownerPath
    return { ownerPath, ordinal, pos: f.tok.end, hintAfter }
  })
}

// Replaces every hint comment with one space, so the text has no hints and the same verb positions
// except for the hint spacing.
export function stripHints(sql: string): string {
  let out = ''
  let last = 0
  for (const t of tokenize(sql)) {
    if (t.kind !== 'hint') continue
    out += sql.slice(last, t.start) + ' '
    last = t.end
  }
  return out + sql.slice(last)
}

function insertAt(text: string, pos: number, insert: string): string {
  return text.slice(0, pos) + insert + text.slice(pos)
}

export function qbHint(n: number): string {
  return ` /*+ QB_NAME(q_${n}) */`
}

// Padded form: one inner space after the open paren. Same verb offset and ordinal as qbHint.
export function paddedQbHint(n: number): string {
  return ` /*+ QB_NAME( q_${n}) */`
}

export const EXPECT_QB = (n: number): ExpectedOwner => ({ hints: [{ name: 'QB_NAME', queryBlock: `q_${n}` }] })

export function fixtureFiles(): string[] {
  return readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.sql')).sort()
}

// Generated and prehinted pairs for every statement of every fixture file.
export function fixturePairs(): HintPair[] {
  const out: HintPair[] = []
  for (const file of fixtureFiles()) {
    const content = readFileSync(path.join(FIXTURE_DIR, file), 'utf8')
    splitFixture(content).forEach((orig, idx) => {
      const stmtIndex = idx + 1
      const base = stripHints(orig)
      const origVerbs = verbs(orig)
      const baseVerbs = verbs(base)
      if (origVerbs.length !== baseVerbs.length) {
        throw new Error(`${file}#${stmtIndex}: verb count changed when hints were removed`)
      }
      baseVerbs.forEach((bv, k) => {
        const ov = origVerbs[k]
        if (ov.hintAfter) {
          out.push({
            id: `${file}#${stmtIndex}@${ov.ownerPath}:${ov.hintAfter.start}`,
            file,
            stmtIndex,
            kind: 'prehinted',
            ownerPath: ov.ownerPath,
            offset: ov.hintAfter.start,
            plain: base,
            hinted: orig,
          })
        } else {
          const compactId = `${file}#${stmtIndex}@${bv.ownerPath}:${bv.pos}`
          out.push({
            id: compactId,
            file,
            stmtIndex,
            kind: 'generated',
            variant: 'compact',
            ownerPath: bv.ownerPath,
            offset: bv.pos,
            plain: base,
            hinted: insertAt(base, bv.pos, qbHint(bv.ordinal)),
            owners: [EXPECT_QB(bv.ordinal)],
          })
          out.push({
            id: `${compactId}:padded`,
            file,
            stmtIndex,
            kind: 'generated',
            variant: 'padded',
            ownerPath: bv.ownerPath,
            offset: bv.pos,
            plain: base,
            hinted: insertAt(base, bv.pos, paddedQbHint(bv.ordinal)),
            owners: [EXPECT_QB(bv.ordinal)],
          })
        }
      })
    })
  }
  return out
}

const QB_OWNER = (qb: string): ExpectedOwner => ({ hints: [{ name: 'QB_NAME', queryBlock: qb }] })

// Hand-written extras. Each plain control has no hints; the hinted form adds the listed owners.
// `path` is the AST dot path of an owner (see ExpectedOwner). Owners without a path are checked by
// the single-owner rule.
export const EXTRA_PAIRS: HintPair[] = [
  extra('short-select', 'SELECT 1', 'SELECT /*+ QB_NAME(q_test) */ 1', [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'q_test' }] }]),
  extra('point-select', 'SELECT id, name FROM t WHERE id = ?', 'SELECT /*+ QB_NAME(q_test) */ id, name FROM t WHERE id = ?', [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'q_test' }] }]),
  extra('adjacent-select', 'SELECT id FROM t', 'SELECT/*+ QB_NAME(q_test) */id FROM t', [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'q_test' }] }]),
  extra('repeated-comments', 'SELECT id FROM t', 'SELECT /*+ QB_NAME(q_test) */ /*+ QB_NAME(other) */ /* c */ id FROM t', [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'q_test' }] }]),
  extra('nested-derived', 'SELECT * FROM (SELECT id FROM t) AS d', 'SELECT * FROM (SELECT /*+ QB_NAME(q_test) */ id FROM t) AS d', [{ hints: [{ name: 'QB_NAME', queryBlock: 'q_test' }] }]),
  extra('join-prefix-param', 'SELECT DISTINCT a.id FROM a JOIN b ON b.id = a.id WHERE a.id = ?', 'SELECT /*+ JOIN_PREFIX(@qb a,b) */ DISTINCT a.id FROM a JOIN b ON b.id = a.id WHERE a.id = ?', [{ path: '', hints: [{ name: 'JOIN_PREFIX', queryBlock: 'qb', tables: [{ table: 'a' }, { table: 'b' }] }] }]),
  extra('cte-seed', 'WITH c AS (SELECT 1 UNION ALL SELECT 2) SELECT * FROM c', 'WITH c AS (SELECT /*+ QB_NAME(seed) */ 1 UNION ALL SELECT 2) SELECT * FROM c', [{ path: 'with.0.stmt.ast', hints: [{ name: 'QB_NAME', queryBlock: 'seed' }] }]),
  extra('cte-main', 'WITH c AS (SELECT 1 UNION ALL SELECT 2) SELECT * FROM c', 'WITH c AS (SELECT 1 UNION ALL SELECT 2) SELECT /*+ QB_NAME(main) */ * FROM c', [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'main' }] }]),
  extra('cte-seed-step-main', 'WITH c AS (SELECT 1 UNION ALL SELECT 2) SELECT * FROM c', 'WITH c AS (SELECT /*+ QB_NAME(seed) */ 1 UNION ALL SELECT /*+ QB_NAME(step) */ 2) SELECT /*+ QB_NAME(main) */ * FROM c', [
    { path: 'with.0.stmt.ast', hints: [{ name: 'QB_NAME', queryBlock: 'seed' }] },
    { path: 'with.0.stmt.ast._next', hints: [{ name: 'QB_NAME', queryBlock: 'step' }] },
    { path: '', hints: [{ name: 'QB_NAME', queryBlock: 'main' }] },
  ]),
  extra('cte-recursive', 'WITH RECURSIVE n AS (SELECT 1 UNION ALL SELECT n + 1 FROM n WHERE n < 5) SELECT * FROM n', 'WITH RECURSIVE n AS (SELECT /*+ QB_NAME(seed) */ 1 UNION ALL SELECT /*+ QB_NAME(rec) */ n + 1 FROM n WHERE n < 5) SELECT * FROM n', [
    { path: 'with.0.stmt.ast', hints: [{ name: 'QB_NAME', queryBlock: 'seed' }] },
    { path: 'with.0.stmt.ast._next', hints: [{ name: 'QB_NAME', queryBlock: 'rec' }] },
  ]),
  extra('cte-multi', 'WITH a AS (SELECT 1 AS x), b AS (SELECT x FROM a) SELECT * FROM b', 'WITH a AS (SELECT 1 AS x), b AS (SELECT /*+ QB_NAME(bq) */ x FROM a) SELECT * FROM b', [{ path: 'with.1.stmt.ast', hints: [{ name: 'QB_NAME', queryBlock: 'bq' }] }]),
  extra('union-lhs', 'SELECT 1 UNION ALL SELECT 2', 'SELECT /*+ QB_NAME(lhs) */ 1 UNION ALL SELECT 2', [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'lhs' }] }]),
  extra('union-rhs', 'SELECT 1 UNION ALL SELECT 2', 'SELECT 1 UNION ALL SELECT /*+ QB_NAME(rhs) */ 2', [{ path: '_next', hints: [{ name: 'QB_NAME', queryBlock: 'rhs' }] }]),
  extra('insert-select-src', 'INSERT INTO t (id) SELECT id FROM u', 'INSERT INTO t (id) SELECT /*+ QB_NAME(src) */ id FROM u', [{ path: 'values', hints: [{ name: 'QB_NAME', queryBlock: 'src' }] }]),
  extra('insert-verb', 'INSERT INTO t (id) SELECT id FROM u', 'INSERT /*+ QB_NAME(w) */ INTO t (id) SELECT id FROM u', [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'w' }] }]),
  extra('explain-child', 'EXPLAIN SELECT 1', 'EXPLAIN SELECT /*+ QB_NAME(y) */ 1', [{ path: 'expr', hints: [{ name: 'QB_NAME', queryBlock: 'y' }] }]),
  extra('explain-format-child', 'EXPLAIN FORMAT=JSON SELECT id FROM t', 'EXPLAIN FORMAT=JSON SELECT /*+ QB_NAME(y) */ id FROM t', [{ path: 'expr', hints: [{ name: 'QB_NAME', queryBlock: 'y' }] }]),
  extra('delete-subquery', 'DELETE FROM t WHERE id IN (SELECT id FROM u)', 'DELETE FROM t WHERE id IN (SELECT /*+ QB_NAME(sub) */ id FROM u)', [{ hints: [{ name: 'QB_NAME', queryBlock: 'sub' }] }]),
  extra('update-subquery', 'UPDATE t SET a = (SELECT MAX(id) FROM u) WHERE id = ?', 'UPDATE t SET a = (SELECT /*+ QB_NAME(sub) */ MAX(id) FROM u) WHERE id = ?', [{ hints: [{ name: 'QB_NAME', queryBlock: 'sub' }] }]),
  extra('update-verb', 'UPDATE t SET a = ? WHERE id = ?', 'UPDATE /*+ QB_NAME(u1) */ t SET a = ? WHERE id = ?', [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'u1' }] }]),
  extra('update-adjacent', 'UPDATE t SET a = ? WHERE id = ?', 'UPDATE/*+ QB_NAME(u1) */t SET a = ? WHERE id = ?', [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'u1' }] }]),
  extra('delete-verb', 'DELETE FROM t WHERE id = ?', 'DELETE /*+ QB_NAME(d1) */ FROM t WHERE id = ?', [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'd1' }] }]),
  extra('replace-verb', 'REPLACE INTO t VALUES (?)', 'REPLACE /*+ QB_NAME(r1) */ INTO t VALUES (?)', [{ path: '', hints: [{ name: 'QB_NAME', queryBlock: 'r1' }] }]),
]

function extra(name: string, plain: string, hinted: string, owners: ExpectedOwner[]): HintPair {
  return { id: `extra:${name}`, file: 'extra', stmtIndex: 0, kind: 'extra', ownerPath: 'extra', offset: 0, plain, hinted, owners }
}

export function allPairs(): HintPair[] {
  return [...fixturePairs(), ...EXTRA_PAIRS]
}

export function sha256(text: string): string {
  return createHash('sha256').update(text).digest('hex')
}

// Identity of the pair set. The route report stores it, and timing refuses a report whose identity
// differs from the current fixtures.
export function pairIdentity(pairs: HintPair[]): { count: number; compact: number; padded: number; prehinted: number; extra: number; sha256: string } {
  const counts = { compact: 0, padded: 0, prehinted: 0, extra: 0 }
  for (const p of pairs) counts[pairVariant(p)]++
  const digest = sha256(JSON.stringify(pairs.map((p) => [p.id, p.plain, p.hinted])))
  return { count: pairs.length, ...counts, sha256: digest }
}

export function fileSha256(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

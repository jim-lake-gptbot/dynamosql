// Parity for the UPDATE with JOIN fast path in src/mysql-fast/update.ts. The candidate build is
// compared with the frozen Peggy reference for parse and astify, with and without includeLocations.
// The reference is compared raw.
// Thrown errors are compared by class and message.
// A counted copy of the candidate bundle must show a fast astify hit, and no Peggy call, for the
// plain INNER JOIN ... ON form.
import assert from 'node:assert/strict'
import { readFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { candidatePath } from '../bench/select.mjs'
import { loadReference, loadRelease } from '../bench/select.mjs'

const Peggy = await loadReference()
const Candidate = await loadRelease()

interface ParserLike {
  astify(sql: string, opt?: unknown): unknown
  parse(sql: string, opt?: unknown): unknown
}

// Tracked inputs: bench/regressions/update-join.json (statements frozen from the ignored reports).
const REGRESSIONS = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'bench', 'regressions')
const corpusSql = (JSON.parse(readFileSync(path.join(REGRESSIONS, 'update-join.json'), 'utf8')) as { statements: string[] }).statements
assert.equal(corpusSql.length, 15, 'expected 15 UPDATE JOIN corpus statements')

const HAND = [
  'UPDATE a INNER JOIN b ON a.id = b.id SET a.v = 1',
  'UPDATE a JOIN b ON a.id = b.id SET b.v = 1',
  'UPDATE a LEFT JOIN b ON a.id = b.id SET a.v = b.w',
  'UPDATE a LEFT OUTER JOIN b ON a.id = b.id SET a.v = 2',
  'UPDATE a RIGHT JOIN b ON a.id = b.id SET a.v = 3',
  'UPDATE a RIGHT OUTER JOIN b USING (id) SET a.v = 3',
  'UPDATE a CROSS JOIN b SET a.v = 1',
  'UPDATE a CROSS JOIN b ON a.id = b.id SET a.v = 1',
  'UPDATE a NATURAL JOIN b SET a.v = 1',
  'UPDATE a STRAIGHT_JOIN b ON a.id = b.id SET a.v = 1',
  'UPDATE a JOIN b ON a.id = b.id JOIN c ON b.id = c.id SET a.v = c.w',
  'UPDATE a JOIN b USING (id) LEFT JOIN c USING (id) SET a.v = 1 WHERE c.w > 0',
  'UPDATE a x JOIN b y ON x.id = y.id SET x.v = y.w',
  'UPDATE a x JOIN b AS y ON x.id = y.id SET x.v = 1 WHERE y.w = 2',
  'UPDATE db1.a JOIN db2.b ON db1.a.id = db2.b.id SET db1.a.v = 1',
  'UPDATE db1.a JOIN db2.b ON a.id = b.id SET a.v = 1',
  'UPDATE a JOIN b ON a.id = b.id SET a.v = 1, b.w = 2 WHERE a.id = 3',
  'UPDATE a JOIN b ON a.id = b.id SET v = 1',
  'UPDATE a JOIN b ON a.id = b.id SET a.v = b.w + a.v WHERE b.k IN (1, 2)',
  'UPDATE a JOIN b ON a.id = b.id SET a.v = 1 ORDER BY a.id',
  'UPDATE a JOIN b ON a.id = b.id SET a.v = 1 LIMIT 5',
  'UPDATE a JOIN b ON a.id = b.id, c SET a.v = 1',
  'UPDATE a JOIN b ON a.id = b.id SET b.v = 1, a.w = 2',
  'UPDATE a JOIN a ON a.id = a.id SET a.v = 1',
  'UPDATE a JOIN b ON a.id = b.id SET a.v = (SELECT MAX(v) FROM c) WHERE a.k = 1',
  'UPDATE a JOIN b ON a.id = b.id SET a.v = 1;',
  'UPDATE a JOIN b SET a.v = 1',
  'UPDATE a JOIN b ON a.id = b.id JOIN c ON b.id = c.id SET c.v = 1, b.w = 2, c.x = 3',
  'UPDATE a JOIN b JOIN c ON b.id = c.id SET a.v = 1',
  'UPDATE a JOIN db2.b ON a.id = b.id SET b.v = 1',
  'UPDATE a x JOIN b ON x.id = b.id SET b.v = 1',
  'UPDATE a LOW_PRIORITY JOIN b ON a.id = b.id SET a.v = 1',
  'UPDATE IGNORE a JOIN b ON a.id = b.id SET a.v = 1',
  'UPDATE `a` JOIN `b` USING (`id`) SET `b`.`v` = 1',
  'UPDATE ta JOIN (SELECT id, v FROM tu) AS d ON ta.id = d.id SET ta.x = d.v + 1',
]

// Malformed neighbours: each must decline to Peggy and throw the same message as Peggy.
const MALFORMED = [
  'UPDATE a JOIN b ON SET a.v = 1',
  'UPDATE a JOIN b ON a.id = b.id',
  'UPDATE a JOIN ON a.id = b.id SET a.v = 1',
  'UPDATE a JOIN b ON a.id = b.id SET',
  'UPDATE a JOIN b ON a.id = b.id SET a.v = 1 JOIN',
  'UPDATE a JOIN b ON a.id = b.id SET a.v = 1 WHERE',
  'UPDATE a JOIN b ON a.id = b.id SET a.v = 1 WHERE a.id = 1 AND',
  'UPDATE a JOIN b ON a.id = b.id, SET a.v = 1',
  'UPDATE a JOIN b ON a.id = b.id SET a.v = 1 extra',
  'UPDATE a LEFT JOIN b SET a.v = 1',
  'UPDATE a JOIN b USING SET a.v = 1',
  'UPDATE a JOIN b USING (id SET a.v = 1',
]

// Generated combinations: join kind x condition x SET form x WHERE, first 100 in a fixed order.
const KINDS = ['JOIN', 'INNER JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'CROSS JOIN', 'LEFT OUTER JOIN']
const CONDS = ['ON a.id = b.id', 'USING (id)', '']
const SETS = ['SET a.v = 1', 'SET a.v = b.w', 'SET b.w = 2', 'SET v = 1', 'SET a.v = 1, b.w = 2']
const WHERES = ['', ' WHERE a.id = 1']
const GENERATED: string[] = []
for (const kind of KINDS) for (const cond of CONDS) for (const set of SETS) for (const where of WHERES) {
  GENERATED.push(`UPDATE a ${kind} b ${cond} ${set}${where}`.replace(/ +/g, ' ').trim())
}
const generated = GENERATED.slice(0, 100)
assert.ok(generated.length === 100, 'expected 100 generated statements')

const ALL = [...new Set([...corpusSql, ...HAND, ...MALFORMED, ...generated])]
const OPTIONS: Array<{ database: string, includeLocations?: boolean }> = [
  { database: 'MySQL' },
  { database: 'MySQL', includeLocations: true },
]

function outcome(fn: () => unknown): { ok: true, value: unknown } | { ok: false, message: string } {
  try {
    return { ok: true, value: fn() }
  } catch (e) {
    return { ok: false, name: (e as Error).name, message: String((e as Error).message) }
  }
}

const peggy = new (Peggy as unknown as new () => ParserLike)()
const candidate = new (Candidate as unknown as new () => ParserLike)()
let checks = 0
for (const sql of ALL) {
  for (const opt of OPTIONS) {
    for (const api of ['parse', 'astify'] as const) {
      const cand = outcome(() => candidate[api](sql, opt))
      const ref = outcome(() => peggy[api](sql, opt))
      const label = `${api} ${JSON.stringify(opt)} ${sql}`
      if (cand.ok && ref.ok) {
        assert.equal(
          JSON.stringify(cand.value),
          JSON.stringify(ref.value),
          `output differs from Peggy: ${label}`,
        )
      } else {
        assert.equal(cand.ok, ref.ok, `accept/reject differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.message, ref.ok ? '' : ref.message, `error differs: ${label}`)
        assert.equal(cand.ok ? '' : cand.name, ref.ok ? '' : ref.name, `error class differs: ${label}`)
      }
      checks += 1
    }
  }
}

// Route check: a counted copy of the candidate bundle records the route for the plain INNER JOIN form.
const bundle = readFileSync(candidatePath(), 'utf8')
const FAST_ASTIFY = '    if (fast !== UNSUPPORTED) return fast.ast;'
const PEGGY_ASTONLY = '  const result = peggyParse(input, parseOptions);'
assert.equal(bundle.split(FAST_ASTIFY).length - 1, 1, 'one AST-only fast return expected')
assert.equal(bundle.split(PEGGY_ASTONLY).length - 1, 1, 'one astOnly Peggy fallback expected')
const dir = mkdtempSync(path.join(os.tmpdir(), 'update-join-'))
const file = path.join(dir, 'update-join-counted.mjs')
writeFileSync(file, bundle
  .replace(FAST_ASTIFY, `    if (fast !== UNSUPPORTED) { globalThis.__uj?.('fast-astify'); return fast.ast; }`)
  .replace(PEGGY_ASTONLY, `globalThis.__uj?.('peggy-astify'); ${PEGGY_ASTONLY}`))
const mod = (await import(pathToFileURL(file).href)) as { Parser: new () => ParserLike }
rmSync(dir, { recursive: true, force: true })
let events: string[] = []
;(globalThis as unknown as { __uj?: (kind: string) => void }).__uj = (kind) => { events.push(kind) }
const INNER_ON = 'UPDATE a INNER JOIN b ON a.id = b.id SET a.v = 1'
events = []
new mod.Parser().astify(INNER_ON, { database: 'MySQL' })
assert.ok(events.includes('fast-astify'), `plain INNER JOIN ON must take the fast path, saw ${events.join(',') || '(none)'}`)
assert.ok(!events.includes('peggy-astify'), `plain INNER JOIN ON must not call Peggy, saw ${events.join(',')}`)
checks += 2

console.log(`update-join checks passed: ${checks} (${ALL.length} statements)`)

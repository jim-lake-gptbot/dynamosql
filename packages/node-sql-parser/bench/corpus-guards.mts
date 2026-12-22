// Shared guard check for a parse() or astify() result (FAST_PARSER.md corpus gate). Used by
// bench/corpus-types.mts, bench/roundtrip.mjs and bench/guard-selftest.mts so all of them apply the
// same generated MySQL guards.
import { isAST, isTableColumnAst } from '../test/types/mysql/types.guard.ts'
import { eachAst } from '../difftest/guard-util.mts'
import { Parser } from '../build/mysql.mjs'

export type GuardFailure = {
  kind: 'wrapper' | 'empty' | 'statement-guard',
  index?: number,
  // Top-level keys of a failing statement that explain the failure (see fieldsThatFix).
  fields?: string[],
  // The statement's `type` literal, reported when no key is named.
  type?: unknown,
}

// One known-good statement per type, parsed by the release build. Used as the donor for the copy edit.
const DONOR_SQL: Record<string, string> = {
  select: 'SELECT 1',
  insert: 'INSERT INTO t VALUES (1)',
  update: 'UPDATE t SET a = 1',
  delete: 'DELETE FROM t',
}
let donors: Map<string, Record<string, unknown>> | undefined
function donorFor(type: unknown): Record<string, unknown> | undefined {
  if (typeof type !== 'string' || !(type in DONOR_SQL)) return undefined
  if (!donors) {
    const p = new Parser()
    // astify returns the statement object itself for a single statement, not an array.
    donors = new Map(Object.entries(DONOR_SQL).map(([t, sql]) => [t, p.astify(sql, { database: 'MySQL' }) as Record<string, unknown>]))
  }
  return donors.get(type)
}

// Names the top-level keys of a failing statement that explain the failure. Three edits are tried for
// each own key, each on a structuredClone, and the same guard runs again:
//   - the key is set to null (fixes a wrong value where null is allowed),
//   - the key is removed (fixes a stray or optional key),
//   - the key takes its value from a known-good statement of the same type (fixes a required key with a
//     wrong value that null cannot repair).
// A key is named when any edit makes the guard pass.
export function fieldsThatFix(value: Record<string, unknown>, guard: (v: unknown) => boolean): string[] {
  const named: string[] = []
  const donor = donorFor(value.type)
  for (const key of Object.keys(value)) {
    const replaced = structuredClone(value)
    replaced[key] = null
    const removed = structuredClone(value)
    delete removed[key]
    const copied = structuredClone(value)
    const hasDonor = donor !== undefined && key in donor
    if (hasDonor) copied[key] = structuredClone(donor[key])
    if (guard(replaced) || guard(removed) || (hasDonor && guard(copied))) named.push(key)
  }
  return named
}

// Returns the statement count and the guard failures for one result. An empty failure list means
// the result passes. The generated guards do not name the failing field, so each `statement-guard`
// failure carries the keys that fix it (fieldsThatFix), or the statement `type` when none do.
export function checkGuards(api: 'parse' | 'astify', result: unknown): { count: number, failures: GuardFailure[] } {
  const failures: GuardFailure[] = []
  if (api === 'parse' && !isTableColumnAst(result)) failures.push({ kind: 'wrapper' })
  const list = [...eachAst(api === 'parse' ? (result as { ast: unknown }).ast : result)]
  if (list.length === 0) failures.push({ kind: 'empty' })
  list.forEach((s, index) => {
    if (isAST(s)) return
    const rec = typeof s === 'object' && s !== null ? s as Record<string, unknown> : undefined
    const fields = rec ? fieldsThatFix(rec, isAST) : []
    failures.push({ kind: 'statement-guard', index, fields, type: rec?.type })
  })
  return { count: list.length, failures }
}

// Text for one failure: the statement index and the named keys, or the statement type when no key is named.
export function describeGuardFailure(f: GuardFailure): string {
  if (f.kind !== 'statement-guard') return f.kind
  const where = `statement ${f.index}`
  if (f.fields && f.fields.length) return `${where} field ${f.fields.join(',')}`
  return `${where} type=${JSON.stringify(f.type)} (no single field fixes it)`
}

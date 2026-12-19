// Records cases where the Peggy output fails the type guard (isSelect). Those cases are
// types issues: the guard models the shape less precisely than Peggy emits it. The fast
// path is still compared exactly with Peggy, so only the guard check is skipped for them.
//
// recordTypesIssue(source, sql, ast) counts each such case and classifies it:
//   - "array: element i failed": a top-level array (multi-statement result) whose element i
//     does not pass the guard. Only the first failing element is named.
//   - "array: no element failed": a top-level array whose elements all pass the guard.
//   - "invalid select": any other non-select value.
// It also deduplicates the failing shapes: the keys and type tags of nested nodes that differ
// from the guard's model.
//
// writeTypesIssues() writes bounded examples and totals to a fresh, git-ignored directory
// under bench-results/mismatches/ (one file per source plus summary.json). It never writes the
// tracked difftest/ directory.
import { isSelect } from '../test/types/mysql/types.guard.ts'
import { mismatchWriter, type MismatchWriter } from './mismatch-output.mts'

interface SourceRecord {
  cases: number
  kinds: Record<string, number>
  shapes: Record<string, number>
  examples: Record<string, string>
}
const pending = new Map<string, SourceRecord>()

// Collects "<key>:<type>" for every nested object whose type is a quoted name node, since the
// guard expects a plain string for those fields.
function shapesOf(value: any, key = '', out = new Set<string>()): Set<string> {
  if (value === null || typeof value !== 'object') return out
  if (Array.isArray(value)) {
    for (const item of value) shapesOf(item, key, out)
    return out
  }
  if (typeof value.type === 'string' && value.type.endsWith('_quote_string') && key !== '') {
    out.add(`${key}:${value.type}`)
  }
  for (const k of Object.keys(value)) shapesOf(value[k], k, out)
  return out
}

// Label for why a value failed the guard. Arrays name the first failing element.
export function issueKind(ast: unknown): string {
  if (!Array.isArray(ast)) return 'invalid select'
  const bad = ast.findIndex((item) => !isSelect(item))
  return bad >= 0 ? `array: element ${bad} failed` : 'array: no element failed'
}

export function recordTypesIssue(source: string, sql: string, ast: unknown): boolean {
  if (isSelect(ast)) return false
  let record = pending.get(source)
  if (!record) {
    record = { cases: 0, kinds: {}, shapes: {}, examples: {} }
    pending.set(source, record)
  }
  record.cases += 1
  const kind = issueKind(ast)
  record.kinds[kind] = (record.kinds[kind] ?? 0) + 1
  const shapes = shapesOf(ast)
  // Fallback when no quoted-name node is involved: each top-level clause and its node type,
  // for example `where:number` for a bare WHERE 1.
  if (shapes.size === 0 && !Array.isArray(ast)) {
    for (const [key, value] of Object.entries((ast ?? {}) as Record<string, any>)) {
      if (value && typeof value === 'object' && typeof value.type === 'string') shapes.add(`${key}:${value.type}`)
    }
  }
  if (shapes.size === 0) shapes.add('(unclassified)')
  for (const shape of shapes) {
    record.shapes[shape] = (record.shapes[shape] ?? 0) + 1
    if (!record.examples[shape]) record.examples[shape] = sql
  }
  return true
}

let writer: MismatchWriter | null = null

// Writes one bounded file per source. summary.json (written by the writer) counts the sources.
export function writeTypesIssues(): void {
  if (pending.size === 0) return
  writer ??= mismatchWriter('types-issue')
  for (const [source, record] of pending) {
    writer.write(`types-issue-${source}.json`, `${JSON.stringify({ source, ...record }, null, 2)}\n`)
  }
}

// Totals for the current run only: cases where Peggy's output failed the guard, and the number
// of distinct failing shapes. Harnesses print these so skipped guard checks stay visible.
export function typesIssueTotals(source: string): { cases: number, shapes: number } {
  const record = pending.get(source)
  return { cases: record?.cases ?? 0, shapes: record ? Object.keys(record.shapes).length : 0 }
}

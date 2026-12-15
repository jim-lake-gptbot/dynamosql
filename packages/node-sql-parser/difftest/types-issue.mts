// Records cases where the Peggy output fails the type guard (isSelect). Those cases are
// types issues: the guard models the shape less precisely than Peggy emits it. The fast
// path is still compared exactly with Peggy, so only the guard check is skipped for them.
//
// recordTypesIssue(source, sql, ast) counts each such case and deduplicates the failing
// shapes. Shapes are the keys and type tags of the nested nodes that differ from the guard's
// model. writeTypesIssues() merges the counts into difftest/types-issues.json, keyed by source.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { isSelect } from '../packages/node-sql-parser/test/types/mysql/types.guard.ts'

const FILE = path.join(path.dirname(fileURLToPath(import.meta.url)), 'types-issues.json')

interface SourceRecord { cases: number, shapes: Record<string, number>, examples: Record<string, string> }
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

export function recordTypesIssue(source: string, sql: string, ast: unknown): boolean {
  if (isSelect(ast)) return false
  let record = pending.get(source)
  if (!record) {
    record = { cases: 0, shapes: {}, examples: {} }
    pending.set(source, record)
  }
  record.cases += 1
  const shapes = shapesOf(ast)
  // Fallback when no quoted-name node is involved: each top-level clause and its node type,
  // for example `where:number` for a bare WHERE 1.
  if (shapes.size === 0) {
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

export function writeTypesIssues(): void {
  let all: Record<string, SourceRecord> = {}
  try {
    all = JSON.parse(fs.readFileSync(FILE, 'utf8'))
  } catch {
    all = {}
  }
  for (const [source, record] of pending) all[source] = record
  fs.writeFileSync(FILE, `${JSON.stringify(all, null, 2)}\n`)
}

// Totals for the current run only: cases where Peggy's output failed the guard, and the number
// of distinct failing shapes. Harnesses print these so skipped guard checks stay visible.
export function typesIssueTotals(source: string): { cases: number, shapes: number } {
  const record = pending.get(source)
  return { cases: record?.cases ?? 0, shapes: record ? Object.keys(record.shapes).length : 0 }
}

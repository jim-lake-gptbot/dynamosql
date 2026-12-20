// Records the shape of every field of every successful MySQL AST, per parent node type.
//
// Populations:
//   workload: the 25,610 DynamoSQL corpus inputs from bench/manifest.mjs (buildCorpusManifest).
//   fixtures: the statements in test/types/mysql/*.sql, split as in bench/fixture-manifest.mjs.
// APIs: astify, and parse().ast. Each run uses default options and
// { parseOptions: { includeLocations: true } }.
//
// For each successful statement, the walk records, per "<parent type>.<field>", the shape of the
// field value: node:<type>, array, null, string, number, boolean, object (no type), or omitted.
// Array elements are recorded under "<parent type>.<field>[]".
//
// Each successful statement also runs through isAST from test/types/mysql/types.guard.ts. Parse
// envelopes also run through isTableColumnAst.
//
// Usage (from the package directory): node --import tsx difftest/shape-inventory.mts
// Writes bench-results/shape-inventory/inventory.json and summary.md. Exits 1 on any guard failure.

import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { buildCorpusManifest } from '../bench/manifest.mjs'
import { FIXTURE_DIR, splitFixture } from '../bench/fixture-manifest.mjs'
import { isAST, isTableColumnAst } from '../test/types/mysql/types.guard.ts'
import { eachAst } from './guard-util.mts'
import { CANDIDATE_BUILD } from './build-candidate.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PACKAGE_DIR = path.resolve(HERE, '..')
const OUT_DIR = path.join(PACKAGE_DIR, 'bench-results', 'shape-inventory')
const { Parser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as {
  Parser: new () => {
    astify(sql: string, opts?: unknown): unknown
    parse(sql: string, opts?: unknown): unknown
  }
}

type Bag = Map<string, number>
const bump = (bag: Bag, key: string, by = 1): void => {
  bag.set(key, (bag.get(key) ?? 0) + by)
}

// Per parent type: number of node objects seen.
const parentCounts: Bag = new Map()
// Per "<type>.<field>": shape -> count of nodes where the field is present.
const fieldShapes = new Map<string, Bag>()

function shapeOf(v: unknown): string {
  if (v === null) return 'null'
  if (Array.isArray(v)) return 'array'
  if (typeof v === 'object') {
    const t = (v as { type?: unknown }).type
    return typeof t === 'string' ? `node:${t}` : 'object'
  }
  return typeof v
}

function recordField(key: string, shape: string): void {
  let bag = fieldShapes.get(key)
  if (!bag) {
    bag = new Map()
    fieldShapes.set(key, bag)
  }
  bump(bag, shape)
}

// `holder` names where a value sits: "<label>.<field>", with "[]" for array elements.
// Typed nodes are labelled by their type. Untyped objects are labelled by `holder`, so
// `aggr_func.args.expr` and each `select.from[]` member stay separate.
function walk(node: unknown, holder: string): void {
  if (Array.isArray(node)) {
    for (const el of node) walk(el, holder)
    return
  }
  if (node === null || typeof node !== 'object') return
  const obj = node as Record<string, unknown>
  const label = typeof obj.type === 'string' ? obj.type : holder
  bump(parentCounts, label)
  for (const [field, value] of Object.entries(obj)) {
    const key = `${label}.${field}`
    recordField(key, shapeOf(value))
    if (Array.isArray(value)) {
      for (const el of value) recordField(`${key}[]`, shapeOf(el))
      walk(value, `${key}[]`)
    } else {
      walk(value, key)
    }
  }
}

interface Tally {
  inputs: number
  ok: number
  rejected: number
  guardChecked: number
  guardFailures: number
  failureSamples: string[]
}

const tallies = new Map<string, Tally>()
function tallyFor(key: string): Tally {
  let t = tallies.get(key)
  if (!t) {
    t = { inputs: 0, ok: 0, rejected: 0, guardChecked: 0, guardFailures: 0, failureSamples: [] }
    tallies.set(key, t)
  }
  return t
}

function failSample(t: Tally, sample: string): void {
  t.guardFailures += 1
  if (t.failureSamples.length < 10) t.failureSamples.push(sample)
}

const OPTION_SETS = {
  default: undefined,
  includeLocations: { parseOptions: { includeLocations: true } },
} as const

const parser = new Parser()

interface Input {
  id: string
  sql: string
}

function runPopulation(population: string, inputs: Input[]): void {
  for (const [optName, opts] of Object.entries(OPTION_SETS)) {
    for (const api of ['astify', 'parse'] as const) {
      const t = tallyFor(`${population}|${api}|${optName}`)
      for (const { id, sql } of inputs) {
        t.inputs += 1
        let result: unknown
        try {
          result = api === 'astify' ? parser.astify(sql, opts) : parser.parse(sql, opts)
        } catch {
          t.rejected += 1
          continue
        }
        t.ok += 1
        const statements = eachAst(api === 'astify' ? result : (result as { ast?: unknown }).ast)
        if (api === 'parse') {
          t.guardChecked += 1
          if (!isTableColumnAst(result)) failSample(t, `${id}: envelope`)
        }
        statements.forEach((stmt, i) => {
          t.guardChecked += 1
          if (!isAST(stmt)) failSample(t, `${id}: statement ${i}`)
          walk(stmt, 'statement')
        })
      }
    }
  }
}

// Workload population.
const manifest = buildCorpusManifest()
const workload: Input[] = manifest.inputs
runPopulation('workload', workload)

// Fixture population, in the same order and ID format as bench/fixture-manifest.mjs.
const fixtureInputs: Input[] = []
for (const file of readdirSync(FIXTURE_DIR).filter((f) => f.endsWith('.sql')).sort()) {
  const content = readFileSync(path.join(FIXTURE_DIR, file), 'utf8')
  splitFixture(content).forEach((sql, index) => {
    fixtureInputs.push({ id: `${file}#${index + 1}`, sql })
  })
}
runPopulation('fixtures', fixtureInputs)

// Assemble the output.
const fields: Record<string, { parentCount: number; shapes: Record<string, number> }> = {}
for (const [key, bag] of [...fieldShapes.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) {
  const parentType = key.slice(0, key.indexOf('.'))
  const present = [...bag.values()].reduce((s, n) => s + n, 0)
  const shapes: Record<string, number> = {}
  for (const [shape, n] of [...bag.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))) shapes[shape] = n
  const parentCount = parentCounts.get(parentType.replace(/\[\]$/, '')) ?? 0
  if (!key.endsWith('[]') && parentCount > present) shapes.omitted = parentCount - present
  fields[key] = { parentCount, shapes }
}

const counts = Object.fromEntries([...tallies.entries()].map(([k, t]) => [k, t]))
const inventory = {
  schema: 'node-sql-parser-shape-inventory/v1',
  populations: { workload: workload.length, fixtures: fixtureInputs.length },
  tallies: counts,
  nodeCounts: Object.fromEntries([...parentCounts.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))),
  fields,
}

mkdirSync(OUT_DIR, { recursive: true })
writeFileSync(path.join(OUT_DIR, 'inventory.json'), `${JSON.stringify(inventory, null, 2)}\n`)

const lines: string[] = ['# Shape inventory', '', '## Calls by population, API and options', '']
lines.push('| population | api | options | inputs | ok | rejected | guard checks | guard failures |')
lines.push('|---|---|---|---|---|---|---|---|')
let totalFailures = 0
for (const [key, t] of tallies) {
  const [population, api, opt] = key.split('|')
  totalFailures += t.guardFailures
  lines.push(`| ${population} | ${api} | ${opt} | ${t.inputs} | ${t.ok} | ${t.rejected} | ${t.guardChecked} | ${t.guardFailures} |`)
}
lines.push('', '## Node counts by type (all runs)', '', '| type | nodes |', '|---|---|')
for (const [type, n] of inventory.nodeCounts ? Object.entries(inventory.nodeCounts) : []) lines.push(`| ${type} | ${n} |`)
lines.push('', '## Field shapes', '')
for (const [key, f] of Object.entries(fields)) {
  lines.push(`- \`${key}\` (parent nodes ${f.parentCount}): ${Object.entries(f.shapes).map(([s, n]) => `${s}=${n}`).join(', ')}`)
}
writeFileSync(path.join(OUT_DIR, 'summary.md'), `${lines.join('\n')}\n`)

for (const [key, t] of tallies) {
  if (t.failureSamples.length) console.log(`guard failures ${key}:`, t.failureSamples)
}
console.log(`workload inputs: ${workload.length}, fixture inputs: ${fixtureInputs.length}`)
console.log(`guard failures total: ${totalFailures}`)
console.log(`wrote ${path.join(OUT_DIR, 'inventory.json')} and summary.md`)
process.exit(totalFailures === 0 ? 0 : 1)

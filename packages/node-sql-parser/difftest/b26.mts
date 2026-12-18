import { referenceParser } from './nested-projection.mts'
// Regression replay for increment B26 of the MySQL fast path. Replays every
// difftest/regressions/b26-*.json case.
//
// For each case:
//   - parse() and astify() on the candidate public Parser (build/mysql.mjs) must
//     deep-equal the frozen baseline (bench/baseline/mysql.mjs), with key order and
//     undefined-vs-missing preserved.
//   - When the baseline throws, the candidate must throw with the same name, message,
//     location, found, and expected.
//   - tryFast must return UNSUPPORTED whenever the baseline throws.
// Exits non-zero on any mismatch and prints the SQL and both outputs.
//
// Usage (from the package dir):
//   npm run difftest   (or node_modules/.bin/tsx difftest/b26.mts from the package dir)

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { BASELINE_BUILD, CANDIDATE_BUILD, buildFastBundle } from './build-candidate.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const REGRESSIONS = path.join(HERE, 'regressions')

const CAND_BUNDLE = await buildFastBundle()
const { tryFast, UNSUPPORTED } = (await import(pathToFileURL(CAND_BUNDLE).href)) as {
  tryFast: (sql: string, opts?: unknown) => unknown
  UNSUPPORTED: symbol
}
const { Parser } = (await import(pathToFileURL(BASELINE_BUILD).href)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
}
const { Parser: CandParser } = (await import(pathToFileURL(CANDIDATE_BUILD).href)) as {
  Parser: new () => { parse(sql: string, opts?: unknown): any, astify(sql: string, opts?: unknown): any }
}
const baseline = referenceParser(new Parser())
const candParser = new CandParser()
const PARSE_OPTS = { database: 'mysql', trimQuery: false }
const candOpts = { includeLocations: false }

function encode(value: any): string {
  if (value === undefined) return '"<undefined>"'
  if (value === null) return 'null'
  if (typeof value === 'bigint') return `{"$bigint":"${value.toString()}"}`
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '{"$num":"-0"}'
    return `{"$num":${JSON.stringify(String(value))}}`
  }
  if (typeof value === 'string') return JSON.stringify(value)
  if (typeof value === 'boolean') return String(value)
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`
  if (typeof value === 'object') {
    const parts = Object.keys(value).map((key) => `${JSON.stringify(key)}:${encode(value[key])}`)
    return `{${parts.join(',')}}`
  }
  return `"<${typeof value}>"`
}

type Outcome = { ok: true, value: unknown } | { ok: false, error: Record<string, unknown> }

function run(fn: () => unknown): Outcome {
  try {
    return { ok: true, value: fn() }
  } catch (err) {
    const e = err as Record<string, unknown>
    return {
      ok: false,
      error: {
        name: e?.name,
        message: e?.message,
        location: e?.location,
        found: e?.found,
        expected: e?.expected,
      },
    }
  }
}

function describe(outcome: Outcome): string {
  return outcome.ok ? `value ${encode(outcome.value)}` : `throws ${encode(outcome.error)}`
}

// Compare two outcomes. Returns a message on mismatch, or null when they agree.
function compare(label: string, base: Outcome, cand: Outcome): string | null {
  if (base.ok !== cand.ok) return `${label}: baseline ${base.ok ? 'returns' : 'throws'}, candidate ${cand.ok ? 'returns' : 'throws'}`
  if (base.ok && cand.ok) {
    return encode(base.value) === encode(cand.value) ? null : `${label}: value differs`
  }
  if (!base.ok && !cand.ok) {
    return encode(base.error) === encode(cand.error) ? null : `${label}: error differs`
  }
  return `${label}: mismatch`
}

const files = fs.readdirSync(REGRESSIONS)
  .filter((name) => /^b26-.*\.json$/.test(name))
  .sort()

let failures = 0
for (const name of files) {
  const { sql } = JSON.parse(fs.readFileSync(path.join(REGRESSIONS, name), 'utf8')) as { sql: string }
  const problems: string[] = []

  const basParse = run(() => baseline.parse(sql, PARSE_OPTS))
  const candParse = run(() => candParser.parse(sql, PARSE_OPTS))
  const basAstify = run(() => baseline.astify(sql, PARSE_OPTS))
  const candAstify = run(() => candParser.astify(sql, PARSE_OPTS))
  const fast = run(() => tryFast(sql, candOpts))

  const parseDiff = compare('parse()', basParse, candParse)
  if (parseDiff) problems.push(parseDiff)
  const astifyDiff = compare('astify()', basAstify, candAstify)
  if (astifyDiff) problems.push(astifyDiff)

  if (!basParse.ok || !basAstify.ok) {
    const fastValue = fast.ok ? fast.value : undefined
    if (!fast.ok || fastValue !== UNSUPPORTED) {
      problems.push('tryFast: baseline throws but tryFast did not return UNSUPPORTED')
    }
  }

  if (problems.length > 0) {
    failures += 1
    console.log(`FAIL ${name}: ${JSON.stringify(sql)}`)
    for (const problem of problems) console.log(`  ${problem}`)
    console.log(`  baseline parse:   ${describe(basParse)}`)
    console.log(`  candidate parse:  ${describe(candParse)}`)
    console.log(`  baseline astify:  ${describe(basAstify)}`)
    console.log(`  candidate astify: ${describe(candAstify)}`)
    console.log(`  tryFast:          ${fast.ok ? encode(fast.value === UNSUPPORTED ? 'UNSUPPORTED' : 'handled') : `throws ${String(fast.error.message)}`}`)
  } else {
    console.log(`ok   ${name}: ${JSON.stringify(sql)}`)
  }
}

console.log(`cases: ${files.length}, failing: ${failures}`)
process.exit(failures > 0 || files.length === 0 ? 1 : 0)

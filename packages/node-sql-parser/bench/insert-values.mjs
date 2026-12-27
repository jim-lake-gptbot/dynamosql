// node bench/insert-values.mjs <mixed|numbers|params|late|varied|expr> <rows> <astify|parse> <pairs> [--vs-control]
// --vs-control skips the original parser during iteration. It never reports a baseline speedup.
// Set INSERT_CONTROL to a copy of the starting build/mysql.mjs for before/after measurements.
import assert from 'node:assert/strict'
import { execFileSync } from 'node:child_process'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { frozenBaselineSha256 } from './fixture-manifest.mjs'

const [shape, size, api, repetitions, mode] = process.argv.slice(2)
const vsControl = mode === '--vs-control'
const worker = vsControl ? undefined : mode
if (vsControl) assert(process.env.INSERT_CONTROL, '--vs-control requires INSERT_CONTROL')
const rows = Number(size)
const pairs = Number(repetitions)
assert(['numbers', 'params', 'mixed', 'late', 'varied', 'expr'].includes(shape))
assert(['astify', 'parse'].includes(api))
assert(Number.isSafeInteger(rows) && rows > 0 && Number.isSafeInteger(pairs) && pairs > 0)
const options = { database: 'MySQL' }
const sql = 'INSERT INTO t (a,b,c,d,e,f) VALUES ' + Array.from({ length: rows }, (_, i) => {
  if (shape === 'params') return '(?,?,?,?,?,?)'
  if (shape === 'numbers') return '(' + [i, i + 1, i + 2, i + 3, i + 4, i + 5].join(',') + ')'
  // Vary literal lengths and conversions. Put an expression early in every row to
  // expose the cost of returning to the general expression parser for subsequent cells.
  if (shape === 'varied' || shape === 'expr') {
    const second = shape === 'expr' ? i + '+1' : String(i + 1)
    const amount = '-' + (i % 173) + '.' + String(i % 100).padStart(2, '0')
    const text = "O''Neil, (" + i + ") " + 'x'.repeat(i % 64)
    return "(" + i + "," + second + ",'" + text + "'," + amount + ",?," + (i % 3 ? 'NULL' : 'DEFAULT') + ")"
  }
  const last = shape === 'late' && i === rows - 1 ? '1+2' : 'DEFAULT'
  return "(" + i + ",'it''s, (" + i + ")',-7.25,NULL,?," + last + ")"
}).join(',')

const builds = { baseline: './baseline/mysql.mjs' }
if (process.env.INSERT_CONTROL) builds.control = pathToFileURL(process.env.INSERT_CONTROL).href
builds.candidate = '../build/mysql.mjs'
delete process.env.MYSQL_FAST_ONLY_TRAP

function count(result) {
  return (api === 'parse' ? result.ast : result).values.values.length
}

async function check() {
  if (!vsControl) frozenBaselineSha256()
  const { Parser: Peggy } = await import('../bench-results/peggy-build/mysql.mjs')
  const expected = new Peggy()[api](sql, options)
  assert.equal(count(expected), rows)
  const { Parser } = await import(builds.candidate)
  const parser = new Parser()
  process.env.MYSQL_FAST_ONLY_TRAP = '1'
  assert.throws(() => parser[api]('SELECT 1', { ...options, parseOptions: { includeLocations: true } }),
    { name: 'FastOnlyTrap' })
  assert.deepStrictEqual(parser[api](sql, options), expected)
  delete process.env.MYSQL_FAST_ONLY_TRAP
}

async function measure(build) {
  const { Parser } = await import(build)
  const parser = new Parser()
  for (let i = 0; i < 3; i++) assert.equal(count(parser[api](sql, options)), rows)
  // Calibrate by doubling the batch. Consume every result and exclude SQL generation,
  // module loading, trap checks and deep comparisons from the timed region.
  function batch(calls) {
    let total = 0
    const start = performance.now()
    for (let i = 0; i < calls; i++) total += count(parser[api](sql, options))
    const elapsed = performance.now() - start
    assert.equal(total, rows * calls)
    return elapsed
  }
  let calls = 1
  while (batch(calls) < 100) calls *= 2
  return { ms: batch(calls) / calls, calls, maxRSSKiB: process.resourceUsage().maxRSS }
}

function median(values) {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

if (worker) {
  assert(Object.hasOwn(builds, worker))
  console.log(JSON.stringify(await measure(builds[worker])))
} else {
  await check()
  const results = {}
  const names = vsControl ? ['control', 'candidate'] : Object.keys(builds)
  for (let pair = 0; pair < pairs; pair++) {
    for (const name of names) {
      const args = [fileURLToPath(import.meta.url), shape, size, api, repetitions, name]
      const sample = JSON.parse(execFileSync(process.execPath, args, { encoding: 'utf8' }))
      results[name] ??= []
      results[name].push(sample)
    }
    names.reverse()
  }
  const summary = {}
  for (const [name, samples] of Object.entries(results)) {
    const ms = median(samples.map(sample => sample.ms))
    summary[name] = { ms, rowsPerSecond: 1000 * rows / ms, nsPerValue: 1e6 * ms / (6 * rows) }
  }
  const speedup = summary.baseline && summary.baseline.ms / summary.candidate.ms
  const improvement = summary.control && summary.control.ms / summary.candidate.ms
  console.log(JSON.stringify({ shape, rows, bytes: Buffer.byteLength(sql), api, pairs, node: process.version,
    speedup, improvement, summary, results }, null, 2))
}

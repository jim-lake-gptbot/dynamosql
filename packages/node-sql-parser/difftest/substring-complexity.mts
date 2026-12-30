// Complexity gate for the MySQL fast parser's SUBSTRING first-argument handling.
//
// The unified site in src/mysql-fast/functions.ts (tryParseSubstringCall) parses a SUBSTRING
// call's first argument exactly once and then dispatches on the delimiter. Before the fix the
// FROM probe re-parsed the first argument through the generic comma path, doubling the visits
// per nesting level (2^depth). This script pins the linear behavior with the test-only probe
// counter fastProbe.substringFirstArg: for nested SUBSTRING statements of depths 1, 2, 4, 8, 16,
// 32 it requires visits(depth) <= 2 * depth (visits(32) <= 64), non-decreasing and linear-bounded
// across all depths. It counts visits only; there are no timing assertions.
//
// A regression to superlinear parsing could run for hours, so the real work runs in a child
// process killed after CHILD_TIMEOUT_MS; a killed child is a failure.
//
// Usage (from the package dir):
//   node --import tsx difftest/substring-complexity.mts   (exits nonzero on failure)

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import process from 'node:process'
import { fileURLToPath } from 'node:url'

const CHILD_ENV = 'SUBSTR_COMPLEXITY_CHILD'
const CHILD_TIMEOUT_MS = 30_000
// visits(depth) must stay within C * depth at every probed depth.
const VISITS_PER_LEVEL = 2
const DEPTHS = [1, 2, 4, 8, 16, 32]

if (process.env[CHILD_ENV] !== '1') {
  // Parent: run this file again as a child with a hard timeout.
  const child = spawnSync(
    process.execPath,
    [...process.execArgv, fileURLToPath(import.meta.url)],
    { stdio: 'inherit', timeout: CHILD_TIMEOUT_MS, env: { ...process.env, [CHILD_ENV]: '1' } },
  )
  if (child.error) {
    console.error(`child run failed: ${child.error.message}`)
    process.exit(1)
  }
  if (child.signal !== null || child.status === null) {
    console.error(`child killed (${child.signal ?? 'no status'}) after ${CHILD_TIMEOUT_MS}ms — possible superlinear parsing regression`)
    process.exit(1)
  }
  process.exit(child.status)
}

// Child: import the CURRENT source directly through tsx. The counter lives in the same module
// instance the parser graph uses (same resolved file path).
const fastMod = await import('../src/mysql-fast.ts')
const { fastProbe } = await import('../src/mysql-fast/functions.ts')
const rawDefault = (fastMod as { default?: unknown }).default
const wrapMysql = (typeof rawDefault === 'function' ? rawDefault : (rawDefault as { default: unknown }).default) as
  (fallback: () => never) => { astOnly(sql: string, opts?: unknown): unknown }

class Declined extends Error {}
const fast = wrapMysql(() => { throw new Declined() })

// Comma-form nesting: the pre-fix exponential path. FROM/FOR nesting exercises the same site.
const commaNested = (depth: number) => `SELECT ${'SUBSTRING('.repeat(depth)}'abc'${',1)'.repeat(depth)}`
const fromNested = (depth: number) => `SELECT ${'SUBSTRING('.repeat(depth)}'abc'${' FROM 1)'.repeat(depth)}`
const mixedNested = (depth: number) => `SELECT ${'SUBSTRING('.repeat(depth)}'abc'${', 1 COLLATE utf8mb4_bin)'.repeat(depth)}`

const rows: Array<[string, number[]]> = []
for (const [label, build] of [['comma', commaNested], ['from', fromNested], ['mixed', mixedNested]] as const) {
  const visits: number[] = []
  for (const depth of DEPTHS) {
    fastProbe.substringFirstArg = 0
    try {
      fast.astOnly(build(depth), { includeLocations: false })
    } catch (e) {
      if (!(e instanceof Declined)) throw e
      assert.fail(`${label} depth ${depth}: fast path declined a statement it must handle`)
    }
    visits.push(fastProbe.substringFirstArg)
    console.log(`${label} depth ${String(depth).padStart(2)}: visits=${fastProbe.substringFirstArg}`)
  }
  // Linear bound at every depth, and non-decreasing (each level adds at least one SUBSTRING call).
  for (let i = 0; i < DEPTHS.length; i += 1) {
    assert.ok(
      visits[i] <= VISITS_PER_LEVEL * DEPTHS[i],
      `${label}: visits(${DEPTHS[i]}) = ${visits[i]} exceeds ${VISITS_PER_LEVEL} * ${DEPTHS[i]}`,
    )
    if (i > 0) assert.ok(visits[i] >= visits[i - 1], `${label}: visits decreased from depth ${DEPTHS[i - 1]} to ${DEPTHS[i]}`)
  }
  assert.ok(visits[DEPTHS.length - 1] <= 64, `${label}: visits(32) = ${visits[DEPTHS.length - 1]} exceeds 64`)
  rows.push([label, visits])
}

console.log(`substring-complexity: ok (${rows.map(([label, visits]) => `${label}=${visits.join(',')}`).join(' | ')})`)
process.exit(0)

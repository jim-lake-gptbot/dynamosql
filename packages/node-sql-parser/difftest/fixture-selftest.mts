// Self-test for the fixture route report check (bench/fixture-routes.mts checkFixtureRouteReport).
//
// Usage: node --import tsx difftest/fixture-selftest.mts --report <route-report.json>
//        The report must come from `bench:fixtures:routes` on the current fixture manifest. There is
//        no default: a report from an older manifest fails check 1, which only says it is stale.
//
// Loads a real report and the tracked manifest, then checks:
//   1. the unmodified report passes
//   2. a stale build hash fails
//   3. a missing ID fails
//   4. reordered IDs fail
//   5. an extra ID fails
//   6. an outcome that differs from the manifest fails
// Exits 1 if the unmodified report fails or any mutated copy passes.

import { readFileSync } from 'node:fs'
import path from 'node:path'
import { checkFixtureRouteReport, type FixtureRouteReport } from '../bench/fixture-routes.mts'
import { FIXTURE_MANIFEST_PATH } from '../bench/fixture-manifest.mjs'

const args = process.argv.slice(2)
const reportIdx = args.indexOf('--report')
if (reportIdx < 0 || args[reportIdx + 1] === undefined) {
  console.error('usage: fixture-selftest.mts --report <route-report.json>')
  process.exit(2)
}
const reportPath = path.resolve(args[reportIdx + 1])

const report = JSON.parse(readFileSync(reportPath, 'utf8')) as FixtureRouteReport
const tracked = JSON.parse(readFileSync(FIXTURE_MANIFEST_PATH, 'utf8')) as {
  identitySha256: string
  entries: { id: string, expected: 'ok' | 'rejected' }[]
}
const context = {
  entries: tracked.entries,
  buildSha256: report.buildSha256,
  identitySha256: tracked.identitySha256,
}

const clone = (): FixtureRouteReport => JSON.parse(JSON.stringify(report)) as FixtureRouteReport

const cases: { name: string, mutate: (r: FixtureRouteReport) => void, expectFail: boolean }[] = [
  { name: 'unmodified report', mutate: () => {}, expectFail: false },
  {
    name: 'stale build hash',
    mutate: (r) => {
      r.buildSha256 = '0'.repeat(64)
    },
    expectFail: true,
  },
  {
    name: 'missing ID',
    mutate: (r) => {
      r.occurrences.splice(100, 1)
      r.calls -= 1
    },
    expectFail: true,
  },
  {
    name: 'reordered IDs',
    mutate: (r) => {
      const [a, b] = [r.occurrences[10], r.occurrences[11]]
      r.occurrences[10] = b
      r.occurrences[11] = a
    },
    expectFail: true,
  },
  {
    name: 'extra ID',
    mutate: (r) => {
      r.occurrences.push({ ...r.occurrences[0], id: 'zz-extra.sql#1' })
      r.calls += 1
    },
    expectFail: true,
  },
  {
    name: 'outcome differs from manifest',
    mutate: (r) => {
      r.occurrences[5].outcome = 'rejected'
    },
    expectFail: true,
  },
]

let failed = 0
const baseline = checkFixtureRouteReport(clone(), context)
console.log(`report: ${reportPath}`)
for (const c of cases) {
  const r = clone()
  c.mutate(r)
  const problems = checkFixtureRouteReport(r, context)
  const rejected = problems.length > 0
  const ok = rejected === c.expectFail
  if (!ok) failed += 1
  console.log(`${ok ? 'pass' : 'FAIL'}  ${c.name}: ${problems.length} problem(s)${problems[0] ? `, first: ${problems[0]}` : ''}`)
}
if (baseline.length > 0) {
  failed += 1
  console.log(`FAIL  unmodified report reports ${baseline.length} problem(s), first: ${baseline[0]}`)
}
console.log(failed === 0 ? 'fixture route self-test passed' : `${failed} self-test case(s) failed`)
process.exitCode = failed === 0 ? 0 : 1

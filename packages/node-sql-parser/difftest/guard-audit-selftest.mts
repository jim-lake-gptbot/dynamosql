// Proves that the guard audit fails when a guard rejects output, even when the candidate and a second
// parser return the same tree. Both fake parsers below return one node that no guard accepts.
//   1. In process: run() and firstGuardFailure() from guard-audit.mts must flag the node.
//   2. CLI: the audit, pointed at a fake release module, must exit 1 and print the failure.
//   3. Control: the audit on the release under test (candidatePath) must exit 0 for one SQL string.
// Output goes to /tmp, so the real bench-results/guard-audit.json is never overwritten.
// Usage (from the package dir): node --import tsx difftest/guard-audit-selftest.mts
// Exit 0 when all checks pass, 1 otherwise.

import { spawnSync } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { candidatePath } from '../bench/select.mjs'
import { firstGuardFailure, run } from './guard-audit.mts'

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const SQL = 'SELECT 1'
const SUITE = 'b1'
const BAD_NODE = { type: 'selftest_bogus', columns: 'x' }

let failed = false
const check = (ok: boolean, message: string): void => {
  if (ok) console.log(`ok    ${message}`)
  else {
    failed = true
    console.error(`FAIL  ${message}`)
  }
}

// 1. Core functions with a fake parser.
const fakeParser = { astify: (): unknown => BAD_NODE }
const outcome = run(fakeParser, SQL)
check(outcome.status === 'accepted', 'in-process: fake parser output is accepted, not rejected')
const hit = outcome.status === 'accepted' ? firstGuardFailure(outcome.ast) : null
check(hit !== null && hit.statementType === 'selftest_bogus', 'in-process: firstGuardFailure flags the shared non-AST node')

// 2. CLI with a fake release module that returns the same node.
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'guard-audit-selftest-'))
try {
  const fakeRelease = path.join(tmp, 'fake-release.mjs')
  fs.writeFileSync(fakeRelease, `export class Parser { astify() { return ${JSON.stringify(BAD_NODE)} } }\n`)
  const auditArgs = ['--import', 'tsx', 'difftest/guard-audit.mts', '--suite', SUITE, '--sql', SQL]
  const env = (build: string, name: string): NodeJS.ProcessEnv => ({
    ...process.env,
    VERIFY_CANDIDATE_BUILD: build,
    GUARD_AUDIT_OUT: path.join(tmp, `${name}.json`),
  })

  const bad = spawnSync(process.execPath, auditArgs, { cwd: PKG, encoding: 'utf8', env: env(fakeRelease, 'fake'), timeout: 120000 })
  check(bad.status === 1, `CLI: audit on the fake release exits 1 (got ${bad.status})`)
  check(/have a guard failure/.test(bad.stderr ?? ''), 'CLI: audit reports the guard failure on stderr')

  const release = candidatePath()
  const good = spawnSync(process.execPath, auditArgs, { cwd: PKG, encoding: 'utf8', env: env(release, 'control'), timeout: 120000 })
  check(good.status === 0, `control: audit on ${path.relative(PKG, release)} exits 0 (got ${good.status})`)
} finally {
  fs.rmSync(tmp, { recursive: true, force: true })
}

process.exitCode = failed ? 1 : 0
if (!failed) console.log('guard-audit selftest passed')

// Proves that a failing difftest fails the runner: exit status 1, the failing script named, and a
// rerun command printed. Runs bench/difftests.mjs with --inject-fail on one script that exits 3.
// Usage (from the package directory): node --import tsx difftest/verify-propagation.mts
// Exit 1 when the runner does not propagate the failure.

import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const RUNNER = path.join(PKG, 'bench', 'difftests.mjs')

const child = spawnSync(process.execPath, [RUNNER, '--only', 'injected-fail', '--inject-fail'], {
  cwd: PKG,
  encoding: 'utf8',
  timeout: 120000,
})
const out = `${child.stdout}${child.stderr}`

assert.equal(child.status, 1, `runner must exit 1 on a failing script, got ${child.status}\n${out}`)
assert.match(out, /FAIL \[self-test\] injected-fail: exit 3/, 'failure line names the script and its exit code')
assert.match(out, /rerun: node -e /, 'failure prints a rerun command')
assert.match(out, /difftest summary: 1 scripts, 0 pass, 1 fail/, 'summary counts the failure')
console.log('verify-propagation: runner exited 1, printed the FAIL line and a rerun command')

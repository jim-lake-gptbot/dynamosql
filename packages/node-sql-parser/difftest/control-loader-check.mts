// Checks for control-loader.mts. The corrupt-fixture case must fail on the SHA-256 check before the module is imported.
// Run from the package dir: tsx difftest/control-loader-check.mts
import assert from 'node:assert/strict'
import { copyFileSync, mkdtempSync, appendFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { CONTROL_FIXTURE, loadControlCtor } from './control-loader.mts'

const dir = mkdtempSync(path.join(os.tmpdir(), 'control-loader-check-'))
try {
  // Copy of the real fixture with one byte appended. It must be rejected before import.
  const corrupt = path.join(dir, 'corrupt-control.mjs')
  copyFileSync(CONTROL_FIXTURE, corrupt)
  appendFileSync(corrupt, '\n// corrupted\n')
  await assert.rejects(loadControlCtor(corrupt), /sha256 .* != expected/)
  console.log('ok: corrupt fixture rejected by sha256 check')

  // Missing file must throw and must not fall back to any other file.
  const missing = path.join(dir, 'does-not-exist.mjs')
  await assert.rejects(loadControlCtor(missing), /control fixture missing/)
  console.log('ok: missing fixture rejected')

  // The real fixture loads and exposes a Parser constructor.
  const Ctor = await loadControlCtor(CONTROL_FIXTURE)
  assert.equal(typeof Ctor, 'function')
  console.log('ok: committed fixture verified and loaded')
} finally {
  rmSync(dir, { recursive: true, force: true })
}

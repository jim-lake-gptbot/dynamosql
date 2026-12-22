// Loads the T29 control bundle: the release build from commit 6b9c5b723450600544c9843141dea729f64e1ba8.
// The fixture is checked in under difftest/fixtures/. Its SHA-256 is verified before the module is imported.
// There is no fallback: a missing or mismatched fixture throws, and the candidate build is never used instead.

import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { PKG_DIR } from './build-candidate.mts'

export const CONTROL_FIXTURE = path.join(PKG_DIR, 'difftest', 'fixtures', 't29-control.mjs')

// The pin used by difftest/t29-time.mts and the control-loader checks.
export const CONTROL_SHA256 = 'f258a4bd40830a131ca6ccf2678ce74289312138abedf242b266b0d18926a1bf'

export function sha256File(file: string): string {
  return createHash('sha256').update(readFileSync(file)).digest('hex')
}

// Verifies the bytes of `file` before importing it, then returns its Parser constructor.
export async function loadControlCtor<T>(file: string = CONTROL_FIXTURE): Promise<new () => T> {
  if (!existsSync(file)) throw new Error(`control fixture missing: ${file}`)
  const actual = sha256File(file)
  if (actual !== CONTROL_SHA256) {
    throw new Error(`control fixture ${file} sha256 ${actual} != expected ${CONTROL_SHA256}`)
  }
  const mod = (await import(pathToFileURL(file).href)) as { Parser: new () => T }
  return mod.Parser
}

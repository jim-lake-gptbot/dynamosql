// Mismatch output for the difftest suites.
//
// Tracked inputs in difftest/regressions/ are read-only during a run. Suites replay them with
// readRegressions() and never write there. New mismatches go to a fresh, git-ignored directory
// under bench-results/mismatches/ through writeMismatches().
//
// writeMismatches(suite, entries, total) writes at most MISMATCH_CAP example files plus a
// summary.json with the full total, and returns the directory path.
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const PKG_ROOT = path.dirname(HERE)
const REGRESSIONS = path.join(HERE, 'regressions')
const OUT_ROOT = path.join(PKG_ROOT, 'bench-results', 'mismatches')

export const MISMATCH_CAP = 50

export interface MismatchSummary {
  suite: string
  total: number
  written: number
  cap: number
  createdAt: string
}

function assertSafeSuite(suite: string): void {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(suite)) throw new Error(`invalid suite name: ${suite}`)
}

// Creates a unique directory bench-results/mismatches/<suite>-<timestamp>-<pid>-XXXXXX.
// mkdtemp guarantees uniqueness even when two runs start in the same millisecond.
export function mismatchDir(suite: string): string {
  assertSafeSuite(suite)
  fs.mkdirSync(OUT_ROOT, { recursive: true })
  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const dir = fs.mkdtempSync(path.join(OUT_ROOT, `${suite}-${stamp}-${process.pid}-`))
  if (isUnderRegressions(dir)) throw new Error(`refusing to write under regressions: ${dir}`)
  return dir
}

export interface MismatchWriter {
  // Mismatch directory. Created on first use, so a clean run creates nothing.
  dir: () => string
  // Writes one example file under dir() when the cap allows it. Returns false past the cap.
  write: (name: string, text: string) => boolean
}

// Per-suite writer. Every write counts toward `total`, and summary.json is rewritten after each
// call, so it always holds the current total and the number of files kept.
export function mismatchWriter(suite: string): MismatchWriter {
  let dir: string | null = null
  let total = 0
  let written = 0
  const dirOf = (): string => {
    if (dir === null) dir = mismatchDir(suite)
    return dir
  }
  return {
    dir: dirOf,
    write: (name: string, text: string): boolean => {
      total += 1
      const base = path.basename(name)
      if (written >= MISMATCH_CAP) {
        writeSummary(dirOf(), { suite, total, written, cap: MISMATCH_CAP, createdAt: new Date().toISOString() })
        return false
      }
      written += 1
      fs.writeFileSync(path.join(dirOf(), base), text)
      writeSummary(dirOf(), { suite, total, written, cap: MISMATCH_CAP, createdAt: new Date().toISOString() })
      return true
    },
  }
}

function writeSummary(dir: string, summary: MismatchSummary): void {
  fs.writeFileSync(path.join(dir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
}

export function isUnderRegressions(target: string): boolean {
  const rel = path.relative(REGRESSIONS, path.resolve(target))
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

// Writes up to MISMATCH_CAP example files (example-001.json, ...) and summary.json.
// `total` is the real count of mismatches, which may be larger than entries.length.
export function writeMismatches(suite: string, entries: unknown[], total: number): string {
  const dir = mismatchDir(suite)
  const kept = entries.slice(0, MISMATCH_CAP)
  kept.forEach((entry, idx) => {
    const file = path.join(dir, `example-${String(idx + 1).padStart(3, '0')}.json`)
    fs.writeFileSync(file, `${JSON.stringify(entry, null, 2)}\n`)
  })
  const summary: MismatchSummary = {
    suite,
    total,
    written: kept.length,
    cap: MISMATCH_CAP,
    createdAt: new Date().toISOString(),
  }
  fs.writeFileSync(path.join(dir, 'summary.json'), `${JSON.stringify(summary, null, 2)}\n`)
  return dir
}

// Read-only replay of tracked regression files whose names match `prefix-<n>.json`.
// Returns parsed contents sorted by file name. Never writes.
export function readRegressions<T = unknown>(prefix: string, dir: string = REGRESSIONS): { file: string, data: T }[] {
  const pattern = new RegExp(`^${prefix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}-\\d+\\.json$`)
  const files = fs.existsSync(dir) ? fs.readdirSync(dir).filter((f) => pattern.test(f)).sort() : []
  return files.map((file) => ({ file, data: JSON.parse(fs.readFileSync(path.join(dir, file), 'utf8')) as T }))
}

export const REGRESSIONS_DIR = REGRESSIONS

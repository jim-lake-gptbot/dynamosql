// Proof test for difftest/mismatch-output.mts.
//
// Induces 500 mismatches (ten times the cap) and checks that:
//   (a) difftest/regressions/ is unchanged: every file's sha256 and the file list match before and after.
//   (b) At most MISMATCH_CAP example files were written, and summary.json holds the full total of 500.
//   (c) The output directory is under bench-results/mismatches/ and not under difftest/regressions/.
// The temporary output directory is removed at the end.
//
// Usage (from the package dir):
//   node --import tsx difftest/mismatch-output-selftest.mts

import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { MISMATCH_CAP, REGRESSIONS_DIR, isUnderRegressions, mismatchWriter, writeMismatches } from './mismatch-output.mts'

const HERE = path.dirname(fileURLToPath(import.meta.url))
const OUT_ROOT = path.join(path.dirname(HERE), 'bench-results', 'mismatches')
const INDUCED = 500

// Hashes every file under dir (relative path and content), so any add, remove, or edit shows.
function hashTree(dir: string): string {
  const hash = crypto.createHash('sha256')
  const walk = (current: string): void => {
    for (const name of fs.readdirSync(current).sort()) {
      const full = path.join(current, name)
      if (fs.statSync(full).isDirectory()) walk(full)
      else {
        hash.update(path.relative(dir, full))
        hash.update(fs.readFileSync(full))
      }
    }
  }
  walk(dir)
  return hash.digest('hex')
}

const before = hashTree(REGRESSIONS_DIR)
const fakes = Array.from({ length: INDUCED }, (_, idx) => ({ sql: `SELECT ${idx}`, messages: ['induced'] }))

// Two paths: the one-shot helper and the per-suite writer the converted suites use.
const dirOne = writeMismatches('selftest', fakes, INDUCED)
const writer = mismatchWriter('selftest')
let accepted = 0
for (const fake of fakes) if (writer.write(`selftest-${accepted + 1}.json`, JSON.stringify(fake))) accepted += 1
const dirTwo = writer.dir()

const after = hashTree(REGRESSIONS_DIR)
const failures: string[] = []

// (a) tracked regressions unchanged
if (before !== after) failures.push('tracked difftest/regressions changed')

// (b) cap and total, checked for both paths
for (const dir of [dirOne, dirTwo]) {
  const examples = fs.readdirSync(dir).filter((f) => f !== 'summary.json')
  if (examples.length > MISMATCH_CAP) failures.push(`${examples.length} example files written, cap is ${MISMATCH_CAP}`)
  const summary = JSON.parse(fs.readFileSync(path.join(dir, 'summary.json'), 'utf8')) as { total: number, written: number, cap: number }
  if (summary.total !== INDUCED) failures.push(`summary total ${summary.total}, expected ${INDUCED}`)
  if (summary.cap !== MISMATCH_CAP) failures.push(`summary cap ${summary.cap}, expected ${MISMATCH_CAP}`)
  if (summary.written !== examples.length) failures.push(`summary written ${summary.written} != ${examples.length} files`)
}
if (accepted !== MISMATCH_CAP) failures.push(`writer accepted ${accepted}, expected ${MISMATCH_CAP}`)

// (c) location
for (const dir of [dirOne, dirTwo]) {
  const rel = path.relative(OUT_ROOT, dir)
  if (rel.startsWith('..') || path.isAbsolute(rel)) failures.push(`output ${dir} is not under bench-results/mismatches`)
  if (isUnderRegressions(dir)) failures.push(`output ${dir} is under difftest/regressions`)
}

// Clean up only the two directories this run created.
for (const dir of [dirOne, dirTwo]) fs.rmSync(dir, { recursive: true, force: true })

if (failures.length > 0) {
  for (const f of failures) console.log(`FAIL ${f}`)
  process.exit(1)
}
console.log(`ok: induced ${INDUCED}, wrote at most ${MISMATCH_CAP} per output, regressions unchanged, output under bench-results`)

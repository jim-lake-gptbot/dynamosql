// Self-test for the strict comparison helper (bench/compare.mjs). Every mutation must make the
// comparison fail, and the unmodified lines must pass. Uses synthetic outcome lines in the oracle
// encoding, so it does not read the committed reference.
// Usage (from the package dir): node --import tsx difftest/compare-selftest.mts
// Exit 1 on any failure.

import assert from 'node:assert/strict'
import { compareOutcomeLines, nestedListOffenders } from '../bench/compare.mjs'
import { decodeValue, encodeValue } from '../bench/oracle.mjs'

const okLine = (id: string, result: unknown): string => JSON.stringify({ id, ok: true, result: encodeValue(result) })
const errLine = (id: string): string =>
  JSON.stringify({ id, ok: false, error: encodeValue({ name: 'SyntaxError', message: 'Expected end of input' }) })

// Root statement carries its own lists. The nested select in `from` carries none.
const rootAst = (): Record<string, unknown> => ({
  type: 'select',
  tableList: ['select::null::t'],
  columnList: ['select::null::x'],
  from: [{ type: 'select', columns: [{ expr: { type: 'column_ref', column: 'x' } }] }],
})

const baseline = (): string[] => [
  okLine('a#1', rootAst()),
  okLine('a#2', { type: 'use', db: 'd' }),
  errLine('a#3'),
  okLine('a#4', { type: 'select', columns: '*' }),
]

let checks = 0
function check(label: string, fn: () => void): void {
  fn()
  checks += 1
  void label
}

check('identical lists pass', () => {
  const r = compareOutcomeLines(baseline(), baseline())
  assert.equal(r.passed, true)
  assert.equal(r.identicalIds, 4)
})

check('changed AST value fails', () => {
  const cand = baseline()
  cand[0] = okLine('a#1', { ...rootAst(), columnList: ['select::null::y'] })
  const r = compareOutcomeLines(baseline(), cand)
  assert.equal(r.passed, false)
  assert.equal(r.differingIds, 1)
})

check('success turned into an error fails', () => {
  const cand = baseline()
  cand[1] = errLine('a#2')
  const r = compareOutcomeLines(baseline(), cand)
  assert.equal(r.passed, false)
  assert.deepStrictEqual(r.firstDifferingIds, [{ id: 'a#2', reference: 'success', candidate: 'error' }])
})

check('missing ID fails', () => {
  const cand = baseline()
  cand.splice(1, 1)
  const r = compareOutcomeLines(baseline(), cand)
  assert.equal(r.passed, false)
  assert.equal(r.sequenceMatch, false)
})

check('reordered IDs fail', () => {
  const cand = baseline()
  ;[cand[0], cand[1]] = [cand[1], cand[0]]
  const r = compareOutcomeLines(baseline(), cand)
  assert.equal(r.passed, false)
  assert.equal(r.sequenceMatch, false)
  assert.deepStrictEqual(r.sequenceMismatchAt, { index: 0, reference: 'a#1', candidate: 'a#2' })
})

check('duplicate line fails', () => {
  const cand = baseline()
  cand.push(cand[0])
  const r = compareOutcomeLines(baseline(), cand)
  assert.equal(r.passed, false)
  assert.equal(r.sequenceMatch, false)
})

check('extra ID with a new name fails', () => {
  const cand = baseline()
  cand.push(okLine('a#5', { type: 'use', db: 'e' }))
  const r = compareOutcomeLines(baseline(), cand)
  assert.equal(r.passed, false)
  assert.equal(r.candidateIds, 5)
})

check('clean nested wrapper has no list offenders', () => {
  assert.deepStrictEqual(nestedListOffenders(decodeValue(encodeValue(rootAst()))), [])
})

check('restored nested tableList is found and fails the comparison', () => {
  const restored = rootAst()
  const from = restored.from as Record<string, unknown>[]
  from[0] = { ...from[0], tableList: ['select::null::t'] }
  assert.deepStrictEqual(nestedListOffenders(decodeValue(encodeValue(restored))), ['$.from[0]'])

  const cand = baseline()
  cand[0] = okLine('a#1', restored)
  const r = compareOutcomeLines(baseline(), cand)
  assert.equal(r.passed, false)
  assert.equal(r.differingIds, 1)
})

console.log(`compare-selftest checks passed: ${checks}`)

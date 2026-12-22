// Regression test for bench/investigation/task15-semantics.mjs. Each parser must be called exactly once per case
// (one astify per side per input variant), and a candidate result that differs from the reference must be counted
// as a result difference. The fake parsers count the calls they actually receive, so the test measures the real
// call counts instead of assuming them.
//
//   node --import tsx difftest/task15-semantics-single-call.mts

import assert from 'node:assert/strict'
import { runSemantics, variantsOf } from '../bench/investigation/task15-semantics.mjs'

const SQL = 'SELECT a FROM t'
const RIGHT = [{ type: 'select', columns: ['a'] }]
const WRONG = [{ type: 'select', columns: ['b'] }]

// Returns `results[n]` on call n (the last entry repeats). Each call is recorded so the test can count them.
function fakeParser(results: unknown[]) {
  const state = { calls: 0, inputs: [] as string[] }
  return {
    state,
    astify(sql: string, options: object): unknown {
      assert.deepEqual(options, { database: 'MySQL' })
      const index = state.calls
      state.calls += 1
      state.inputs.push(sql)
      return results[Math.min(index, results.length - 1)]
    },
  }
}

// One case: the candidate returns WRONG on its first call. The reference and candidate must each be called once,
// and the difference must be counted as a result difference.
{
  const ref = fakeParser([RIGHT])
  const cand = fakeParser([WRONG, RIGHT])
  const out = runSemantics({
    refParser: ref,
    candParser: cand,
    cases: [{ variant: 'full', source: SQL, sql: SQL }],
  })
  assert.equal(ref.state.calls, 1, 'reference must be called exactly once')
  assert.equal(cand.state.calls, 1, 'candidate must be called exactly once')
  assert.deepEqual(ref.state.inputs, [SQL])
  assert.deepEqual(cand.state.inputs, [SQL])
  assert.equal(out.counts.variants, 1)
  assert.equal(out.counts.identical, 0)
  assert.equal(out.counts.resultDiffer, 1)
  assert.equal(out.counts.referenceOk, 1)
  console.log('ok: wrong candidate result rejected, one reference call and one candidate call')
}

// Every variant of one source string: one call per side for each variant. The counts must equal the number of
// cases, with no extra calls for any variant.
{
  const cases = variantsOf(SQL).map(({ variant, sql }) => ({ variant, source: SQL, sql }))
  const ref = fakeParser([RIGHT])
  const cand = fakeParser([RIGHT])
  const out = runSemantics({ refParser: ref, candParser: cand, cases })
  assert.equal(cases.length, 5, 'variantsOf must yield the full string, three cuts and the junk insert')
  assert.equal(ref.state.calls, cases.length, 'reference must be called once per variant')
  assert.equal(cand.state.calls, cases.length, 'candidate must be called once per variant')
  assert.deepEqual(ref.state.inputs, cases.map((c) => c.sql))
  assert.deepEqual(cand.state.inputs, cases.map((c) => c.sql))
  assert.equal(out.counts.variants, cases.length)
  assert.equal(out.counts.identical, cases.length)
  assert.equal(out.counts.resultDiffer, 0)
  console.log(`ok: ${cases.length} variants, ${ref.state.calls} reference calls and ${cand.state.calls} candidate calls`)
}

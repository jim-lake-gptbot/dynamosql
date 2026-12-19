// Regression test for bench/investigation/task15-semantics.mjs. Each parser must be called exactly once per input,
// and the diff and the observation record must come from that same captured value.
//
// The candidate fake returns a wrong result on its first call and the correct result on any later call. If the sweep
// reran the candidate for the observation record, the second call would make the mismatch disappear from the record
// and the rejection would be lost. The test asserts the mismatch is reported, the recorded candidate value is the first
// (wrong) one, and each side was called exactly once.
//
//   npx tsx difftest/task15-semantics-single-call.mts

import assert from 'node:assert/strict'
import { runSemantics } from '../bench/investigation/task15-semantics.mjs'
import { encodeValue } from '../bench/oracle.mjs'

const SQL = 'SELECT a FROM t'
const RIGHT = [{ type: 'select', columns: ['a'] }]
const WRONG = [{ type: 'select', columns: ['b'] }]

function fakeParser(results: unknown[]) {
  const state = { calls: 0 }
  return {
    state,
    astify(sql: string, options: object): unknown {
      assert.equal(sql, SQL)
      assert.deepEqual(options, { database: 'MySQL' })
      const index = state.calls
      state.calls += 1
      const next = results[Math.min(index, results.length - 1)]
      return next
    },
  }
}

// Candidate returns WRONG on call 1 and RIGHT on call 2. Only the first call should be used.
const base = fakeParser([RIGHT])
const cand = fakeParser([WRONG, RIGHT])

const out = runSemantics({
  baseParser: base,
  candParser: cand,
  cases: [{ variant: 'full', source: SQL, sql: SQL }],
  withObservations: true,
})

assert.equal(base.state.calls, 1, 'baseline must be called exactly once')
assert.equal(cand.state.calls, 1, 'candidate must be called exactly once')

// The mismatch is rejected: it is counted as a result difference, not as identical.
assert.equal(out.counts.identical, 0)
assert.equal(out.counts.resultDiffer, 1)
assert.equal(out.counts.variants, 1)

// The approval record holds the same captured values the diff used.
assert.equal(out.observations.length, 1)
const [obs] = out.observations
assert.equal(obs.scope, 'variant')
assert.equal(obs.variant, 'full')
assert.deepEqual(obs.options, { database: 'MySQL' })
assert.deepEqual(obs.baseline, { ok: true, value: encodeValue(RIGHT) })
assert.deepEqual(obs.candidate, { ok: true, value: encodeValue(WRONG) })

// Without the observation flag the sweep still rejects, and still calls each side once.
const base2 = fakeParser([RIGHT])
const cand2 = fakeParser([WRONG, RIGHT])
const plain = runSemantics({
  baseParser: base2,
  candParser: cand2,
  cases: [{ variant: 'full', source: SQL, sql: SQL }],
})
assert.equal(plain.counts.resultDiffer, 1)
assert.equal(plain.observations.length, 0)
assert.equal(base2.state.calls, 1)
assert.equal(cand2.state.calls, 1)

console.log('ok: wrong first result rejected, one call per side, observation matches the diff')

// Nested wrapper restoration. The reference carries tableList and columnList on a nested query wrapper.
// A candidate without those lists matches the projected reference, so it is explained and is not a
// checked observation. A candidate restored to the frozen lists equals the raw reference, yet checked
// mode must record it as a projection-only observation.
const WRAPPED_REF = [{ type: 'select', from: [{ expr: { ast: { type: 'select', columns: ['a'] }, tableList: ['t'], columnList: ['a'] } }] }]
const WRAPPED_CAND = [{ type: 'select', from: [{ expr: { ast: { type: 'select', columns: ['a'] } } }] }]

const wrappedOk = runSemantics({
  baseParser: fakeParser([WRAPPED_REF]),
  candParser: fakeParser([WRAPPED_CAND]),
  cases: [{ variant: 'full', source: SQL, sql: SQL }],
  withObservations: true,
})
assert.equal(wrappedOk.counts.rawDiffering, 1)
assert.equal(wrappedOk.counts.explainedByProjection, 1)
assert.equal(wrappedOk.counts.projectionOnly, 0)
assert.equal(wrappedOk.observations.length, 0)

const wrappedRestored = runSemantics({
  baseParser: fakeParser([WRAPPED_REF]),
  candParser: fakeParser([WRAPPED_REF]),
  cases: [{ variant: 'full', source: SQL, sql: SQL }],
  withObservations: true,
})
assert.equal(wrappedRestored.counts.identical, 1)
assert.equal(wrappedRestored.counts.projectionOnly, 1)
assert.equal(wrappedRestored.observations.length, 1)
assert.deepEqual(wrappedRestored.observations[0].candidate, { ok: true, value: encodeValue(WRAPPED_REF) })

console.log('ok: projected match is explained, restored nested lists are a checked observation')

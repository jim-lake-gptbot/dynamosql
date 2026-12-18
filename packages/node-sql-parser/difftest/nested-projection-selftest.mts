// Self-test for the reference-only projection in nested-projection.mts. Each case builds a
// reference result, projects it, and checks that a comparison against a broken candidate fails
// (or, for the unrelated-object case, that projection leaves the object alone).
import assert from 'node:assert/strict'
import { projectOutcome, projectReference } from './nested-projection.mts'

// Order-, undefined- and hole-preserving encoder. Equality of encodings is the comparator.
function enc(v: unknown): string {
  if (v === undefined) return 'undefined'
  if (v === null || typeof v !== 'object') return JSON.stringify(v)
  if (Array.isArray(v)) {
    const parts: string[] = []
    for (let i = 0; i < v.length; i += 1) parts.push(i in v ? enc(v[i]) : 'hole')
    return `[${parts.join(',')}]`
  }
  return `{${Object.keys(v).map((k) => `${JSON.stringify(k)}:${enc((v as Record<string, unknown>)[k])}`).join(',')}}`
}

function wrapper(column: string, parentheses: boolean): Record<string, unknown> {
  const w: Record<string, unknown> = {
    ast: { type: 'select', columns: [{ expr: { type: 'column_ref', column } }] },
    tableList: ['select::null::t'],
    columnList: [`select::null::${column}`],
  }
  if (parentheses) w.parentheses = true
  return w
}

function legacyParse(column = 'a', parentheses = true, outerTables = ['select::null::t1']): Record<string, unknown> {
  return {
    tableList: outerTables,
    columnList: ['select::null::x'],
    ast: {
      type: 'select',
      columns: [{ expr: { type: 'column_ref', column: 'x' } }],
      from: [{ expr: wrapper(column, parentheses) }],
    },
  }
}

// The projected reference must equal the candidate, which has no nested list keys.
function candidateFrom(ref: Record<string, unknown>): Record<string, unknown> {
  return structuredClone(ref)
}
function withoutNestedLists(ref: Record<string, unknown>): Record<string, unknown> {
  const c = structuredClone(ref) as { ast: { from: Array<{ expr: Record<string, unknown> }> } }
  for (const item of c.ast.from) {
    delete item.expr.tableList
    delete item.expr.columnList
  }
  return c as unknown as Record<string, unknown>
}

let checks = 0
function check(label: string, fn: () => void): void {
  checks += 1
  fn()
  console.log(`ok   ${label}`)
}

// 1. The projection of the legacy output equals a candidate with no nested lists.
check('projection of legacy parse equals candidate without nested lists', () => {
  const ref = legacyParse()
  const projected = projectReference('parse', ref)
  assert.equal(enc(projected), enc(withoutNestedLists(ref)))
})

// 2. A leaked key on the candidate is reported.
check('leaked nested key on candidate fails', () => {
  const ref = legacyParse()
  const projected = projectReference('parse', ref)
  const leaked = withoutNestedLists(ref) as { ast: { from: Array<{ expr: Record<string, unknown> }> } }
  leaked.ast.from[0].expr.tableList = []
  assert.notEqual(enc(projected), enc(leaked))
})

// 3. A changed inner column is reported.
check('changed inner column fails', () => {
  const ref = legacyParse('a')
  const projected = projectReference('parse', ref)
  const changed = withoutNestedLists(legacyParse('b'))
  assert.notEqual(enc(projected), enc(changed))
})

// 4. A lost parenthesis is reported.
check('lost parenthesis fails', () => {
  const ref = legacyParse('a', true)
  const projected = projectReference('parse', ref)
  const lost = withoutNestedLists(legacyParse('a', false))
  assert.notEqual(enc(projected), enc(lost))
})

// 5. A changed outer list is reported, and projection keeps the outer list.
check('changed outer list fails and projection keeps outer list', () => {
  const ref = legacyParse('a', true, ['select::null::t1'])
  const projected = projectReference('parse', ref) as Record<string, unknown>
  assert.deepEqual(projected.tableList, ['select::null::t1'])
  const changedOuter = withoutNestedLists(legacyParse('a', true, ['select::null::t2']))
  assert.notEqual(enc(projected), enc(changedOuter))
})

// 6. An unrelated object with list keys is not a wrapper, so projection leaves it untouched.
check('unrelated object with list keys is left untouched', () => {
  const unrelated = { tableList: ['x'], columnList: ['y'], other: 1 }
  const projected = projectReference('astify', { items: [unrelated] }) as { items: Array<Record<string, unknown>> }
  assert.deepEqual(projected.items[0], unrelated)
  // An object whose ast is not a select is not a wrapper either.
  const notSelect = { ast: { type: 'update' }, tableList: ['t'], columnList: ['c'] }
  const projected2 = projectReference('astify', { wrap: notSelect }) as { wrap: Record<string, unknown> }
  assert.deepEqual(projected2.wrap, notSelect)
})

// 7. A changed error is reported. Errors are never projected.
check('changed error fails', () => {
  const error = { name: 'SyntaxError', message: 'Expected X', location: { line: 1 } }
  const projected = projectOutcome('parse', { ok: false, error })
  assert.equal(enc(projected), enc({ ok: false, error }))
  const changed = { ok: false, error: { ...error, message: 'Expected Y' } }
  assert.notEqual(enc(projected), enc(changed))
})

// 8. Projection does not mutate its input, and preserves holes and undefined.
check('input is not mutated and holes and undefined are preserved', () => {
  const ref = legacyParse()
  const before = enc(ref)
  const holes: unknown[] = [1, , undefined] // eslint-disable-line no-sparse-arrays
  const projectedRef = projectReference('parse', { ...ref, holes }) as Record<string, unknown>
  assert.equal(enc(ref), before)
  assert.equal(enc(projectedRef.holes), enc(holes))
})

console.log(`nested-projection selftest: ${checks} checks passed`)

// 9. Checked corpus split: a difference that is only a wrapper list key is explained by
// projection, and a difference in an inner column is not.
{
  const { projectedOutcomeDiffers } = await import('../bench/checked-corrections.mts')
  const { encodeValue } = await import('../bench/oracle.mjs')
  const wrapped = (column: string, lists: boolean) => {
    const w: Record<string, unknown> = { ast: { type: 'select', column } }
    if (lists) { w.tableList = ['t']; w.columnList = ['c'] }
    return { ok: true, value: encodeValue({ from: [{ expr: w }] }) as never }
  }
  checks += 1
  assert.equal(projectedOutcomeDiffers(wrapped('a', true) as never, wrapped('a', false) as never), false)
  console.log('ok   checked split: list-key-only difference is explained by projection')
  checks += 1
  assert.equal(projectedOutcomeDiffers(wrapped('a', true) as never, wrapped('b', false) as never), true)
  console.log('ok   checked split: changed inner column is not explained')
}

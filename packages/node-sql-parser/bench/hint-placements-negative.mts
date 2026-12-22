// Negative control for bench/hint-placements.mts. Each corruption must be reported as a failure by the
// same checks the placement checker uses (ownerProblems, hintOwners, strict deep equality on sqlify input).
// If any corruption goes unreported, the checker is too weak and this script exits 1.
//
// Corruptions, on one padded pair and its hinted AST from the candidate build:
//   1. wrong expected owner for a padded pair (the reference owner is replaced by another QB_NAME)
//   2. sibling-leaked hint (an optimizer_hints field is added to a child node of the statement)
//   3. mutated input AST inside a fake sqlify wrapper (the wrapper adds a key to its input, then sqlifies)
//   4. dropped padded hint (the statement's optimizer_hints is deleted)
// Run: node --import tsx bench/hint-placements-negative.mts

import path from 'node:path'
import { deepStrictEqual } from 'node:assert/strict'
import { isDeepStrictEqual } from 'node:util'
import { allPairs, pairVariant } from './hint-fixtures.mts'
import {
  OPTS,
  PKG,
  type Owner,
  hintOwners,
  loadBuild,
  nodeAt,
  ownerProblems,
  referenceOwners,
  requireFile,
  rootOf,
} from './hint-checks.mts'

const CAND_PATH = requireFile(process.env.HINT_CAND ?? path.join(PKG, 'build', 'mysql.js'), 'candidate build')
const PEGGY_PATH = requireFile(process.env.PEGGY_BUILD ?? path.join(PKG, 'bench-results', 'peggy-build', 'mysql.mjs'), 'Peggy reference build')

const cand = await loadBuild(CAND_PATH)
const ref = await loadBuild(PEGGY_PATH)

const pair = allPairs().find((p) => pairVariant(p) === 'padded')
if (!pair) throw new Error('no padded pair in the fixtures')

const expected: Owner[] = referenceOwners(ref, pair.hinted)
const hintedAst = rootOf(cand.astify(pair.hinted, OPTS)) as Record<string, unknown>
if (expected.length !== 1) throw new Error(`expected one reference owner, got ${expected.length}`)
if (ownerProblems(hintedAst, expected, pair).length !== 0) {
  throw new Error('uncorrupted control fails the owner check; the negative control is not valid')
}
console.log(`pair ${pair.id}`)
console.log(`clean control: owner check passes, owners ${JSON.stringify(expected)}`)

const results: { name: string, caught: boolean, detail: string }[] = []

// 1. Wrong expected owner for a padded pair.
{
  const wrong: Owner[] = expected.map((o) => ({ ...o, hints: [{ name: 'QB_NAME', queryBlock: 'q_9' }] }))
  const problems = ownerProblems(hintedAst, wrong, pair)
  results.push({ name: 'wrong expected owner', caught: problems.length > 0, detail: problems[0] ?? 'no problem reported' })
}

// 2. Sibling-leaked hint: a child node of the statement carries optimizer_hints.
{
  // Attach the hint to a child of the root that is not the owner node (the owner path is expected[0].path).
  const leaked = structuredClone(hintedAst) as Record<string, unknown>
  const ownerKey = (expected[0].path ?? '').split('.')[0]
  const sibling = Object.keys(leaked).find((k) => k !== ownerKey && leaked[k] !== null && typeof leaked[k] === 'object')
  if (sibling === undefined) throw new Error('no sibling object node to leak into')
  ;(leaked[sibling] as Record<string, unknown>).optimizer_hints = expected[0].hints
  const problems = ownerProblems(leaked, expected, pair)
  results.push({ name: 'sibling-leaked hint', caught: problems.length > 0, detail: problems[0] ?? 'no problem reported' })
}

// 3. Mutated input AST inside a fake sqlify wrapper. The wrapper adds an own key with value undefined,
// which strict deep equality counts as a change. The mutation check is the one in hint-placements.mts.
{
  const fakeSqlify = (ast: unknown): string => {
    ;(ast as Record<string, unknown>).probe = undefined
    return cand.sqlify(ast, OPTS)
  }
  const ast = structuredClone(hintedAst)
  const before = structuredClone(ast)
  let detail = 'no problem reported'
  let caught = false
  try {
    fakeSqlify(ast)
    deepStrictEqual(ast, before)
  } catch (e) {
    caught = true
    detail = String((e as Error).message).split('\n')[0].slice(0, 160)
  }
  results.push({ name: 'mutated sqlify input', caught, detail })
}

// 4. Dropped padded hint: the statement loses its optimizer_hints.
{
  // Drop the hint from the owner node itself (expected[0].path), not from the root.
  const dropped = structuredClone(hintedAst) as Record<string, unknown>
  const ownerNode = nodeAt(dropped, expected[0].path ?? '') as Record<string, unknown>
  delete ownerNode.optimizer_hints
  const problems = ownerProblems(dropped, expected, pair)
  const owners = hintOwners(dropped)
  results.push({ name: 'dropped padded hint', caught: problems.length > 0 && owners.length === 0, detail: problems[0] ?? 'no problem reported' })
}

let missed = 0
for (const r of results) {
  console.log(`${r.caught ? 'CAUGHT' : 'MISSED'} ${r.name}: ${r.detail}`)
  if (!r.caught) missed++
}
console.log(`corruptions ${results.length}, caught ${results.length - missed}, missed ${missed}`)
process.exitCode = missed === 0 ? 0 : 1

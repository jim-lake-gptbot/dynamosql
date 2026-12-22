// Round trip over every positive MySQL fixture on both APIs (astify and parse), release build.
// Per input: guard-check the parse result, sqlify, require the input AST to be unchanged by the
// print, then reparse the printed SQL and guard-check it again, and require a stable second print.
// Run: node --import tsx bench/roundtrip.mjs. Exits nonzero on any failure.
import { Parser } from '../build/mysql.mjs'
import { splitFixture } from '../bench/fixture-manifest.mjs'
import { checkGuards, describeGuardFailure } from './corpus-guards.mts'
import { readFileSync, readdirSync } from 'node:fs'
import { deepStrictEqual } from 'node:assert/strict'
const dir = new URL('../test/types/mysql/', import.meta.url).pathname
const p = new Parser(), o = { database: 'MySQL' }
const APIS = ['astify', 'parse']
const counts = Object.fromEntries(APIS.map(api => [api, { inputs: 0, pass: 0, fail: 0 }]))
const fails = []

// Returns the statement AST that sqlify takes: the array for astify, the `ast` field for parse.
function astOf(api, result) { return api === 'parse' ? result.ast : result }

function fail(id, api, pass, field, sql, detail) {
  fails.push({ id, api, pass, field, sql, detail })
}

// Runs one pass (initial or reprint) of guard check and print. Returns the printed SQL and the
// reparsed statement AST for the next pass, or null if this pass failed.
function runPass(id, api, pass, sql) {
  let result
  try { result = p[api](sql, o) } catch (e) { fail(id, api, pass, 'parse-throw', sql, String(e.message).slice(0, 160)); return null }
  const guard = checkGuards(api, result)
  for (const f of guard.failures) {
    fail(id, api, pass, describeGuardFailure(f), sql, 'guard failed')
  }
  if (guard.failures.length) return null
  const ast = astOf(api, result)
  const clone = structuredClone(ast)
  let out
  try { out = p.sqlify(ast, o) } catch (e) { fail(id, api, pass, 'sqlify-throw', sql, String(e.message).slice(0, 160)); return null }
  try { deepStrictEqual(ast, clone) } catch (e) { fail(id, api, pass, 'input-mutated', sql, String(e.message).split('\n')[0].slice(0, 160)); return null }
  return { out }
}

for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
  for (const [i, sql] of splitFixture(readFileSync(dir + f, 'utf8')).entries()) {
    const id = `${f}#${i + 1}`
    for (const api of APIS) {
      counts[api].inputs++
      const before = fails.length
      const first = runPass(id, api, 'initial', sql)
      if (first) {
        // Reprint: guard-check the reparsed printed SQL, then require a stable second print.
        const second = runPass(id, api, 'reprint', first.out)
        if (second && second.out !== first.out) fail(id, api, 'reprint', 'stable-print', first.out, `second print differs: ${second.out.slice(0, 160)}`)
      }
      if (fails.length === before) counts[api].pass++; else counts[api].fail++
    }
  }
}

console.log(JSON.stringify(counts, null, 1))
for (const x of fails) {
  console.log(`FAIL ${x.id} | api=${x.api} | pass=${x.pass} | field=${x.field} | ${x.detail} | sql=${x.sql.replace(/\s+/g, ' ').slice(0, 200)}`)
}
process.exitCode = fails.length ? 1 : 0

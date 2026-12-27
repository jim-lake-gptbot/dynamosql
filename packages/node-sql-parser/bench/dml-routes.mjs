// Untimed. Classify by the standalone grammar so WITH, nested queries and TABLE
// are counted under the statement they produce. Keep every fixture occurrence.
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { Parser } from '../build/mysql.mjs'
import { Parser as Peggy } from '../bench-results/peggy-build/mysql.mjs'
import { FIXTURE_DIR, splitFixture } from './fixture-manifest.mjs'

const release = new Parser()
const peggy = new Peggy()
const families = new Set(['insert', 'replace', 'update', 'delete', 'select', 'values', 'call', 'load_data'])
const methods = ['astify', 'parse']
const counts = {}
const misses = []
const differences = []
const options = { database: 'MySQL' }

process.env.MYSQL_FAST_ONLY_TRAP = '1'
for (const api of methods) {
  assert.throws(() => release[api]('SELECT 1', { ...options, parseOptions: { includeLocations: true } }),
    { name: 'FastOnlyTrap' }, 'Expected a release build with the Peggy trap')
}

for (const file of readdirSync(FIXTURE_DIR).filter(name => name.endsWith('.sql')).sort()) {
  const queries = splitFixture(readFileSync(join(FIXTURE_DIR, file), 'utf8'))
  for (const [index, sql] of queries.entries()) {
    const id = file + '#' + (index + 1)
    const ast = peggy.astify(sql, options)
    const statements = Array.isArray(ast) ? ast : [ast]
    if (!statements.some(stmt => families.has(stmt.type))) continue
    const family = statements.length === 1 ? astType(statements[0], sql) : 'batch'
    const row = counts[family] ??= { total: 0, astify: 0, parse: 0 }
    row.total++
    for (const api of methods) {
      const expected = api === 'astify' ? ast : peggy.parse(sql, options)
      let actual
      try {
        actual = release[api](sql, options)
      } catch (error) {
        if (error.name !== 'FastOnlyTrap') throw error
        misses.push({ id, api, family, reason: error.reason, pos: error.pos })
        continue
      }
      row[api]++
      if (!isDeepStrictEqual(actual, expected)) differences.push({ id, api, family })
    }
  }
}

function astType(stmt, sql) {
  // Peggy represents standalone TABLE as SELECT *.
  return stmt.type === 'select' && /^\s*TABLE\b/i.test(sql) ? 'table' : stmt.type
}

console.log(JSON.stringify({ counts, misses, differences }, null, 2))
if (differences.length || (process.argv.includes('--require-native') && misses.length)) process.exitCode = 1

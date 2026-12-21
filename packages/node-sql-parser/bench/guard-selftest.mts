// Self-test for the guard field naming in bench/corpus-guards.mts. Plants two deliberate failures on real
// ASTs and checks that the failing top-level field is named. Exits 1 if a planted field is not named.
// Run: node --import tsx bench/guard-selftest.mts
import { Parser } from '../build/mysql.mjs'
import { checkGuards, describeGuardFailure } from './corpus-guards.mts'

const p = new Parser()
const o = { database: 'MySQL' }
const cases: { name: string, api: 'astify', ast: object, expect: string }[] = []

// A real SELECT with `columns` replaced by a number.
const select = structuredClone(p.astify('SELECT a FROM t', o)) as Record<string, unknown>
select.columns = 5
cases.push({ name: 'select columns=5', api: 'astify', ast: select, expect: 'columns' })

// A real INSERT with `partition` replaced by an expr_list node (the guard expects string names or null).
const insert = structuredClone(p.astify('INSERT INTO t PARTITION (p0) VALUES (1)', o)) as Record<string, unknown>
insert.partition = { type: 'expr_list', value: [] }
cases.push({ name: 'insert partition=expr_list', api: 'astify', ast: insert, expect: 'partition' })

let bad = 0
for (const c of cases) {
  const { failures } = checkGuards(c.api, c.ast)
  const text = failures.map(describeGuardFailure).join(' | ')
  const named = failures.some(f => f.kind === 'statement-guard' && f.fields?.includes(c.expect))
  console.log(`${named ? 'OK  ' : 'FAIL'} ${c.name}: expected field ${c.expect}, got: ${text || '(no failure)'}`)
  if (!named) bad++
}
process.exitCode = bad ? 1 : 0

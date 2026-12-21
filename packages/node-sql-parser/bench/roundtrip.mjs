import { Parser } from '../build/mysql.mjs'
import { splitFixture } from '../bench/fixture-manifest.mjs'
import { readFileSync, readdirSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
const dir = new URL('../test/types/mysql/', import.meta.url).pathname
const p = new Parser(), o = { database: 'MySQL' }
const fails = []
let n = 0
for (const f of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
  for (const [i, sql] of splitFixture(readFileSync(dir + f, 'utf8')).entries()) {
    n++
    let out = null
    try {
      const a = p.astify(sql, o); out = p.sqlify(a, o)
      const b = p.astify(out, o)
      if (!isDeepStrictEqual(p.sqlify(b, o), out)) fails.push({ id: `${f}#${i + 1}`, kind: 'unstable', sql, out })
    } catch (e) { fails.push({ id: `${f}#${i + 1}`, kind: out === null ? 'first' : 'reparse', sql, out, err: String(e.message).slice(0, 120) }) }
  }
}
console.log(n, 'statements;', fails.length, 'round-trip failures')
for (const x of fails) console.log(x.id, x.kind, '|', x.sql.replace(/\s+/g, ' ').slice(0, 90), '=>', (x.out || '').slice(0, 90))
process.exitCode = fails.length ? 1 : 0

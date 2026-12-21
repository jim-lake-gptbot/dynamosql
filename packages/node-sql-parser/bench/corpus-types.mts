// Corpus type check (FAST_PARSER.md): both APIs on every positive fixture against the generated MySQL
// guards, plus the other package-local SQL inputs. Run: node --import tsx bench/corpus-types.mts
import { Parser } from '../build/mysql.mjs'
import { splitFixture } from '../bench/fixture-manifest.mjs'
import { isAST, isTableColumnAst } from '../test/types/mysql/types.guard.ts'
import { eachAst } from '../difftest/guard-util.mts'
import { readFileSync, readdirSync } from 'node:fs'
const dir = new URL('../test/types/mysql/', import.meta.url).pathname
const p = new Parser(), options = { database: 'MySQL' }
// A syntax rejection is Peggy's SyntaxError, or an Error the grammar throws on purpose for a statement it
// recognises but MySQL rejects (e.g. 'LIMIT must come before FOR UPDATE'). TypeError, RangeError and other
// built-in error classes are parser crashes.
function isRejection(e: unknown): boolean {
  return e instanceof Error && (e.name === 'SyntaxError' || e.constructor === Error)
}
const stats = { parse: { ok: 0, reject: 0, type: 0, crash: 0 }, astify: { ok: 0, reject: 0, type: 0, crash: 0 } }
const fails = []
let inputs = 0, statements = 0
for (const file of readdirSync(dir).filter(f => f.endsWith('.sql')).sort()) {
  for (const [i, sql] of splitFixture(readFileSync(dir + file, 'utf8')).entries()) {
    const id = file + '#' + (i + 1); inputs++
    for (const api of ['parse', 'astify'] as const) {
      let result
      try { result = p[api](sql, options) } catch (e) { const k = isRejection(e) ? 'reject' : 'crash'; stats[api][k]++; fails.push({ id, api, kind: k, msg: String((e as Error).message).slice(0, 100) }); continue }
      if (result == null) { stats[api].type++; fails.push({ id, api, kind: 'undefined' }); continue }
      let good = true
      if (api === 'parse' && !isTableColumnAst(result)) { good = false; fails.push({ id, api, kind: 'wrapper' }) }
      const list = [...eachAst(api === 'parse' ? (result as { ast: unknown }).ast : result)]
      if (list.length === 0) { good = false; fails.push({ id, api, kind: 'empty' }) }
      for (const s of list) if (!isAST(s)) { good = false; fails.push({ id, api, kind: 'statement-guard' }) }
      if (api === 'parse') statements += list.length
      if (good) stats[api].ok++; else stats[api].type++
    }
  }
}
console.log(JSON.stringify({ inputs, statements, stats }, null, 1))
// Other package-local inputs. rejected/*.sql must all be syntax rejections. edge-cases.json has
// its own expectations; empty or whitespace input returns no statement and is counted separately.
const other: Record<string, { inputs: number, ok: number, intendedReject: number, unexpectedReject: number, type: number, crash: number, emptyResult: number }> = {}
const rdir = dir + 'rejected/'
for (const file of readdirSync(rdir).filter(f => f.endsWith('.sql')).sort()) {
  const text = readFileSync(rdir + file, 'utf8').split('\n').filter(l => !l.startsWith('--')).join('\n')
  const s = other['rejected/' + file] = { inputs: 0, ok: 0, intendedReject: 0, unexpectedReject: 0, type: 0, crash: 0, emptyResult: 0 }
  for (const [i, sql] of splitFixture(text).entries()) {
    s.inputs++
    for (const api of ['parse', 'astify'] as const) {
      try { p[api](sql, options); s.ok++; fails.push({ id: 'rejected/' + file + '#' + (i + 1), api, kind: 'accepted-rejected-input' }) } catch (e) { if (isRejection(e)) s.intendedReject++; else { s.crash++; fails.push({ id: 'rejected/' + file + '#' + (i + 1), api, kind: 'crash', msg: String(e) }) } }
    }
  }
}
const edge = JSON.parse(readFileSync(new URL('./fixtures/edge-cases.json', import.meta.url), 'utf8')) as { id: string, sql: string, expect: string }[]
const es = other['bench/fixtures/edge-cases.json'] = { inputs: 0, ok: 0, intendedReject: 0, unexpectedReject: 0, type: 0, crash: 0, emptyResult: 0 }
for (const c of edge) {
  es.inputs++
  for (const api of ['parse', 'astify'] as const) {
    let result
    try { result = p[api](c.sql, options) } catch (e) {
      if (!isRejection(e)) { es.crash++; fails.push({ id: c.id, api, kind: 'crash' }) } else if (c.expect === 'error') es.intendedReject++; else { es.unexpectedReject++; fails.push({ id: c.id, api, kind: 'unexpected-reject' }) }
      continue
    }
    if (c.expect === 'error') { fails.push({ id: c.id, api, kind: 'accepted-expected-error' }); continue }
    const body = api === 'parse' ? (result as { ast: unknown }).ast : result
    const list = Array.isArray(body) && body.length === 0 ? [] : [...eachAst(body)]
    // Empty or whitespace-only input: parse gives { ast: [] } and astify gives []. Counted as an empty
    // result, never as a type success. The parse wrapper is still checked.
    if (list.length === 0) { es.emptyResult++; if (api === 'parse' && !isTableColumnAst(result)) fails.push({ id: c.id, api, kind: 'wrapper' }); continue }
    let good = api !== 'parse' || isTableColumnAst(result)
    for (const s of list) if (!isAST(s)) good = false
    if (good) es.ok++; else { es.type++; fails.push({ id: c.id, api, kind: 'guard' }) }
  }
}
console.log(JSON.stringify(other, null, 1))
for (const f of fails) console.log(JSON.stringify(f))
process.exitCode = fails.length ? 1 : 0

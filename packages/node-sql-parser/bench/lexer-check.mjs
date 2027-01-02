// Untimed source check for token storage changes. Run with the saved control from TODO.md.
// CONTROL_DIR=... node --import tsx bench/lexer-check.mjs
import assert from 'node:assert/strict'
import { readFileSync, readdirSync } from 'node:fs'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { FIXTURE_DIR, splitFixture } from './fixture-manifest.mjs'

assert(process.env.CONTROL_DIR, 'Set CONTROL_DIR to the saved package snapshot')
assert(!process.env.MYSQL_FAST_ONLY_TRAP, 'Unset MYSQL_FAST_ONLY_TRAP for this diagnostic')
const control = await loadParser(resolve(process.env.CONTROL_DIR, 'src'))
const candidate = await loadParser(new URL('../src/', import.meta.url))
assert.notEqual(control.stream, candidate.stream, 'Control must be a separate copy of src')

async function loadParser(root) {
  const dir = typeof root === 'string' ? pathToFileURL(root + '/') : root
  const entry = await import(new URL('mysql-fast.ts', dir).href)
  const tokens = await import(new URL('mysql-fast/tokens.ts', dir).href)
  // tsx may expose a CommonJS exports object under default.
  const wrap = typeof entry.default === 'function' ? entry.default : entry.default.default
  const TokenStream = tokens.TokenStream ?? tokens.default.TokenStream
  // Declines are observable here. Public output and Peggy parity belong to the release gate.
  const parse = wrap(() => undefined)
  return { parse, astOnly: parse.astOnly, TokenStream, stream: TokenStream.prototype }
}

const inputs = []
for (const name of readdirSync(FIXTURE_DIR).filter(f => f.endsWith('.sql')).sort()) {
  const statements = splitFixture(readFileSync(join(FIXTURE_DIR, name), 'utf8'))
  for (const [i, statement] of statements.entries()) {
    inputs.push({ id: name + '#' + (i + 1), sql: statement.trim() })
  }
}
assert(inputs.length > 0)
const options = { includeLocations: false }

function compare(actual, expected, id) {
  assert.deepStrictEqual(actual, expected, id)
  assert.equal(JSON.stringify(actual), JSON.stringify(expected), id + ' key order')
}

// Count calls including first allocation. Never use this patched process for timing.
function countGrowth(parser, cases = inputs) {
  const { stream, astOnly } = parser
  const original = stream.grow
  assert.equal(typeof original, 'function', 'Update the counter if TokenStream.grow changes')
  let grows = 0
  stream.grow = function (...args) {
    grows++
    return original.apply(this, args)
  }
  try {
    for (const { sql } of cases) astOnly(sql, options)
    return grows
  } finally {
    stream.grow = original
  }
}

const growth = { control: countGrowth(control), candidate: countGrowth(candidate) }
const native = { astOnly: 0, parse: 0 }
for (const api of Object.keys(native)) {
  for (const { id, sql } of inputs) {
    const expected = control[api](sql, options)
    compare(candidate[api](sql, options), expected, api + ' ' + id)
    if (expected !== undefined) native[api]++
  }
}

// The VALUES cursor can discard a buffered token and reuse its ordinal for a
// later token of the same kind. Exercise both a decoded and an unread replacement
// when compacting. The control reads the same source offsets without seeking.
const replacements = [
  ["'old'", "''"],
  ['"old"', '"new"'],
  ['`old`', '`a``b`'],
  ['12', '3.40e-2'],
  ['@a', '@b.c'],
]
for (const [first, next] of replacements) {
  const sql = '(' + first + ',' + next + ')'
  const expected = new control.TokenStream(sql).at(3)
  assert.ok(expected, sql)
  for (const readBeforeCompact of [false, true]) {
    const stream = new candidate.TokenStream(sql)
    assert.ok(stream.at(1), sql)
    stream.seekTo(1, first.length + 2)
    stream.codeAt(1)
    if (readBeforeCompact) compare(stream.at(1), expected, 'after seek ' + sql)
    assert.equal(stream.compactKeepLast(), 1, sql)
    compare(stream.at(0), expected, 'after compact ' + sql)
    assert.strictEqual(stream.at(0), stream.at(0), sql)
  }
}

// Keep an AST live over more calls than there are pooled buffers, then mutate a
// caller-owned array. Both recycling and handing a previous caller's array back fail here.
const variable = 'SELECT @1'
const expected = control.astOnly(variable)
const held = candidate.astOnly(variable)
for (let i = 0; i < 8; i++) candidate.astOnly('SELECT @1 + 1')
compare(held, expected, 'retained AST')
held.columns[0].expr.members.push('caller')
compare(candidate.astOnly(variable), expected, 'caller mutation')

// Interrupt a live stream after it has published tokens. The inner call must not
// overwrite those slots. Verify recovery after an exception at the same point.
const outer = 'SELECT @1 + 1'
const outerExpected = control.astOnly(outer)
assert(outerExpected)
function interrupt(callback) {
  const { stream } = candidate
  // For this input the second fill publishes the variable token.
  const original = stream.fillOne
  assert.equal(typeof original, 'function', 'Update the counter if TokenStream.fillOne changes')
  let fills = 0
  stream.fillOne = function (...args) {
    const result = original.apply(this, args)
    if (++fills === 2) callback()
    return result
  }
  try {
    const result = candidate.astOnly(outer)
    assert(fills >= 2, 'Stream interruption did not run')
    compare(result, outerExpected, 'outer call')
  } finally {
    stream.fillOne = original
  }
}
interrupt(() => compare(candidate.parse('SELECT 1'), control.parse('SELECT 1'), 'nested parse'))
const stop = new Error('interrupted stream')
assert.throws(() => interrupt(() => { throw stop }), error => error === stop)
compare(candidate.astOnly(outer), outerExpected, 'after exception')

// Direct grammar callers can keep streams alive beyond a wrapped parse. They
// must neither reserve both pool slots forever nor alias a later parse.
const direct = [new candidate.TokenStream(variable), new candidate.TokenStream(outer)]
const expectedCode = direct[0].codeAt(1)
assert.equal(direct[1].codeAt(1), expectedCode)
const short = [{ sql: 'SELECT 1' }, { sql: 'SELECT 1' }]
assert.equal(countGrowth(candidate, short), 0, 'Direct streams exhausted the pool')
for (const stream of direct) {
  assert.equal(stream.codeAt(1), expectedCode, 'Direct stream overwritten by pooled parse')
  assert.equal(stream.textAt(1), '@1')
}
console.log(JSON.stringify({ fixtures: inputs.length, native, growth }))

// Untimed source diagnostic. Run with node_modules/.bin/tsx difftest/token-traffic.mts.
// --replay-t26 uses the 114 review inputs instead of the frozen speed corpus.
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { assertManifestIdentity, readFrozenIdentity } from '../bench/manifest.mjs'
import { tryFast, UNSUPPORTED } from '../src/mysql-fast.ts'
import { TokenStream } from '../src/mysql-fast/tokens.ts'
import type { Token } from '../src/mysql-fast/scanner.ts'

function workload() {
  if (process.argv.length === 2) {
    const manifest = assertManifestIdentity(readFrozenIdentity().identitySha256)
    return { source: manifest.identitySha256, inputs: manifest.inputs as { sql: string }[] }
  }
  if (process.argv.length !== 3 || process.argv[2] !== '--replay-t26') {
    throw new Error('Usage: tsx difftest/token-traffic.mts [--replay-t26]')
  }
  const replay = fileURLToPath(new URL('./replay-t26.mjs', import.meta.url))
  const output = execFileSync(process.execPath, [replay, '--all'], { encoding: 'utf8' })
  const inputs = output.split('\n').filter(line => line.startsWith('{'))
    .map(line => JSON.parse(line)).filter(row => typeof row.sql === 'string')
  if (inputs.length !== 114) throw new Error('Unexpected T26 replay size')
  return { source: 'T26 diagnostic', inputs }
}

function counters() {
  return {
    calls: 0, streamsRead: 0, requests: 0, sameIndex: 0, backwards: 0,
    buffered: 0, undefinedResults: 0, tokensScanned: 0, words: 0, lowercaseWords: 0,
  }
}

const { source, inputs } = workload()
const hits = counters()
const declines = counters()
const previous = new WeakMap<TokenStream, number>()
const original = TokenStream.prototype.at
let current = counters()

// Count the actual lazy prefix, including intermediate tokens scanned for lookahead.
// A repeated index can be an end-of-input check. It need not be a buffered hit.
function countedAt(this: TokenStream, index: number) {
  const buffer: Token[] = Reflect.get(this, 'buffer')
  if (!Array.isArray(buffer)) throw new Error('TokenStream buffer layout changed')
  const before = buffer.length
  const last = previous.get(this)
  current.requests++
  if (last === undefined) current.streamsRead++
  else if (last === index) current.sameIndex++
  else if (index < last) current.backwards++
  previous.set(this, index)
  if (index >= 0 && index < before) current.buffered++
  const token = original.call(this, index)
  if (token === undefined) current.undefinedResults++
  for (let i = before; i < buffer.length; i++) {
    const added = buffer[i]
    current.tokensScanned++
    if (added.kind === 'word') {
      current.words++
      if (/[a-z]/.test(added.text)) current.lowercaseWords++
    }
  }
  return token
}

try {
  TokenStream.prototype.at = countedAt
  for (const { sql } of inputs) {
    current = counters()
    current.calls = 1
    const result = tryFast(sql.trim(), { includeLocations: false })
    const total = result === UNSUPPORTED ? declines : hits
    for (const key of Object.keys(current) as (keyof typeof current)[]) total[key] += current[key]
  }
} finally {
  TokenStream.prototype.at = original
}
if (!hits.requests && !declines.requests) throw new Error('No token requests observed')
console.log(JSON.stringify({ source, hits, declines }, null, 2))

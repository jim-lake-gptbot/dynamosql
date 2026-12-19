// Verifies that the Peggy-only MySQL bundle contains no fast-parser code.
// Usage: node bench/peggy-build-check.mjs <bundle.js> <bundle.js.map>
import { createHash } from 'node:crypto'
import { readFileSync } from 'node:fs'

const [bundlePath, mapPath] = process.argv.slice(2)
if (!bundlePath || !mapPath) {
  console.error('usage: node bench/peggy-build-check.mjs <bundle.js> <bundle.js.map>')
  process.exit(2)
}

// Markers that only exist when the fast parser is bundled.
const MARKERS = ['mysql-fast', 'wrapMysql', 'mysql-fast:unsupported']
const FAST_SOURCE = /(^|\/)src\/mysql-fast/

const bundle = readFileSync(bundlePath)
const text = bundle.toString('utf8')
const map = JSON.parse(readFileSync(mapPath, 'utf8'))
const sources = map.sources ?? []

const failures = []
for (const marker of MARKERS) {
  if (text.includes(marker)) failures.push(`bundle text contains "${marker}"`)
}
for (const source of sources) {
  if (FAST_SOURCE.test(source)) failures.push(`sourcemap lists fast-parser module ${source}`)
}

const sha256 = createHash('sha256').update(bundle).digest('hex')
console.log(`modules: ${sources.length}`)
console.log(`sha256: ${sha256}  ${bundlePath}`)

if (failures.length > 0) {
  for (const failure of failures) console.error(`FAIL: ${failure}`)
  process.exit(1)
}
console.log('OK: no fast-parser modules or markers in bundle')

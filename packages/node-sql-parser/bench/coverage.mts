// Coverage for the fast MySQL path (src/mysql-fast*.ts).
//
// Builds nothing. Run `npm run build:mysql` first so build/mysql.mjs and build/mysql.mjs.map exist.
//
// Usage: node --import tsx bench/coverage.mts [options]
//   --ref <git ref>          changed-since ref (default 6fb9a26)
//   --difftests a,b,c        difftest names to run (default: the fast-parser list below)
//   --only <name>            run only difftest <name>; implies --skip-tests and --skip-route
//   --skip-difftests         do not run difftests
//   --skip-tests             do not run npm run test:only
//   --skip-route             do not run bench/route-report.mts
//   --timeout <ms>           per-job timeout (default 280000)
//   --v8-root <dir>          write V8 dumps here (default: bench-results/coverage/<timestamp>/v8)
//   --reuse                  with --v8-root, skip a job whose dump directory already has .json files
//   --samples <n>            source-map samples (default 200)
//   --explain <file:line>    print the per-process ranges that decide the blocks starting on that line
//
// Counting rule (applied to every block range B, from every process):
//   1. Within one process, V8 block ranges nest. The count of a process at offset x is the count of the
//      innermost range containing x: the smallest range; for equal starts, the one with the smaller end.
//      Ranges of one process are never compared with another process's ranges when computing this.
//   2. The count of B in process P is count_P(B.start). It is evaluated only in processes that contain
//      B's function (identified by the function's first range start offset, fnStart). A function that is
//      lazy and absent in some process is not evaluated there.
//   3. B is covered when any evaluated process has count_P(B.start) > 0.
//   4. A line is executable when a block starts on it. It is covered when any block starting on it is
//      covered. Blocks are mapped to src through build/mysql.mjs.map.
//   Changed means the mapped source line is in `git diff -U0 <ref>` for src/mysql-fast and src/mysql-fast.ts.
//
// Output: <outdir>/report.md and report.json.

import { spawnSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { TraceMap, originalPositionFor, decodedMappings } from '@jridgewell/trace-mapping'

const PKG = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const BUILD = path.join(PKG, 'build', 'mysql.mjs')
const MAP_FILE = `${BUILD}.map`
const BUILD_URL = pathToFileURL(BUILD).href
const SRC_PREFIX = 'src/mysql-fast'
const SRC_SINGLE = 'src/mysql-fast.ts'

const DEFAULT_DIFFTESTS = [
  'json-table', 'json-table-more', 'union-derived', 'union-mixed', 'union-subquery', 'derived-more',
  'grouped-derived', 'update-join', 'collate', 'dml-subquery', 'ctas-insert-more', 'windows-functions',
  'window-refs', 'alter-scanner', 'api-parity', 'fast-only', 'b65', 'b54',
]
const DIFFTEST_ARGS: Record<string, string[]> = {
  'window-refs': ['--control', 'build/mysql.mjs', '--candidate', 'build/mysql.mjs'],
}

// JS reserved words plus the literals that look like identifiers. Source-map samples skip these.
const JS_KEYWORDS = new Set([
  'abstract', 'arguments', 'await', 'boolean', 'break', 'byte', 'case', 'catch', 'char', 'class', 'const',
  'continue', 'debugger', 'default', 'delete', 'do', 'double', 'else', 'enum', 'eval', 'export', 'extends',
  'false', 'final', 'finally', 'float', 'for', 'function', 'goto', 'if', 'implements', 'import', 'in',
  'instanceof', 'int', 'interface', 'let', 'long', 'native', 'new', 'null', 'package', 'private',
  'protected', 'public', 'return', 'short', 'static', 'super', 'switch', 'synchronized', 'this', 'throw',
  'throws', 'transient', 'true', 'try', 'typeof', 'undefined', 'var', 'void', 'volatile', 'while', 'with',
  'yield', 'async', 'of', 'get', 'set', 'NaN', 'Infinity',
])

interface Options {
  ref: string
  difftests: string[]
  skipDifftests: boolean
  skipTests: boolean
  skipRoute: boolean
  timeoutMs: number
  v8Root: string | null
  reuse: boolean
  samples: number
  explain: { file: string; line: number } | null
}

function parseArgs(argv: string[]): Options {
  const opts: Options = {
    ref: '6fb9a26',
    difftests: DEFAULT_DIFFTESTS,
    skipDifftests: false,
    skipTests: false,
    skipRoute: false,
    timeoutMs: 280000,
    v8Root: null,
    reuse: false,
    samples: 200,
    explain: null,
  }
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    switch (arg) {
      case '--ref': opts.ref = argv[++i]; break
      case '--difftests': opts.difftests = argv[++i].split(',').filter(Boolean); break
      case '--only': {
        const name = argv[++i]
        if (!name) throw new Error('--only needs a difftest name')
        opts.difftests = [name]
        opts.skipTests = true
        opts.skipRoute = true
        break
      }
      case '--skip-difftests': opts.skipDifftests = true; break
      case '--skip-tests': opts.skipTests = true; break
      case '--skip-route': opts.skipRoute = true; break
      case '--timeout': opts.timeoutMs = Number(argv[++i]); break
      case '--v8-root': opts.v8Root = path.resolve(argv[++i]); break
      case '--reuse': opts.reuse = true; break
      case '--samples': opts.samples = Number(argv[++i]); break
      case '--explain': {
        const [file, line] = argv[++i].split(':')
        opts.explain = { file, line: Number(line) }
        break
      }
      default: throw new Error(`unknown argument: ${arg}`)
    }
  }
  return opts
}

// ---------- counting rule ----------

export interface Range {
  start: number
  end: number
  count: number
}

// For each query offset, the count of the innermost range containing it, or null when no range
// contains it. Ranges must come from one process. Laminar nesting is assumed (V8 block ranges).
export function innermostCounts(ranges: Range[], queries: number[]): (number | null)[] {
  const byStart = [...ranges].sort((a, b) => a.start - b.start || b.end - a.end)
  const byStartQueries = queries.map((x, i) => [x, i] as const).sort((a, b) => a[0] - b[0])
  const out: (number | null)[] = new Array(queries.length).fill(null)
  const stack: Range[] = []
  let next = 0
  for (const [x, idx] of byStartQueries) {
    // Push ranges that begin at or before x. Among equal starts, the outer (larger end) goes first.
    // Ranges that end at or before the next range's start are already closed and are popped.
    while (next < byStart.length && byStart[next].start <= x) {
      const r = byStart[next]
      next++
      while (stack.length > 0 && stack[stack.length - 1].end <= r.start) stack.pop()
      stack.push(r)
    }
    while (stack.length > 0 && stack[stack.length - 1].end <= x) stack.pop()
    if (stack.length > 0) out[idx] = stack[stack.length - 1].count
  }
  return out
}

// Count of block B in one process, or null when B's function is absent from that process, or when no
// range of that process contains B.start. innermost ranges are computed inside the process only.
export function blockCountInProcess(
  proc: { ranges: Range[]; fnStarts: Set<number> },
  block: { start: number; fnStart: number },
): number | null {
  if (!proc.fnStarts.has(block.fnStart)) return null
  return innermostCounts(proc.ranges, [block.start])[0]
}

export function blockCovered(
  processes: { ranges: Range[]; fnStarts: Set<number> }[],
  block: { start: number; fnStart: number },
): boolean {
  return processes.some(p => {
    const c = blockCountInProcess(p, block)
    return c !== null && c > 0
  })
}

// Synthetic cases for the counting rule. Throws on the first failure.
export function selfTest(): number {
  let checks = 0
  const check = (name: string, got: unknown, want: unknown) => {
    checks++
    if (got !== want) throw new Error(`self-test failed: ${name}: got ${String(got)}, want ${String(want)}`)
  }
  const proc = (ranges: Range[], fnStarts: number[]) => ({ ranges, fnStarts: new Set(fnStarts) })

  // Nested outer 5, inner 0: the inner block is uncovered, the outer covered.
  const nested = proc([{ start: 0, end: 100, count: 5 }, { start: 10, end: 20, count: 0 }], [0])
  check('nested inner count', blockCountInProcess(nested, { start: 10, fnStart: 0 }), 0)
  check('nested inner covered', blockCovered([nested], { start: 10, fnStart: 0 }), false)
  check('nested outer covered', blockCovered([nested], { start: 0, fnStart: 0 }), true)

  // Same start: outer 5 over [0,100], inner 0 over [0,50]. The inner wins at offset 0.
  const sameStart = proc([{ start: 0, end: 100, count: 5 }, { start: 0, end: 50, count: 0 }], [0])
  check('same-start inner count', blockCountInProcess(sameStart, { start: 0, fnStart: 0 }), 0)
  check('same-start inner covered', blockCovered([sameStart], { start: 0, fnStart: 0 }), false)

  // Two processes, one with 0 and one with 3: covered by the second.
  const zero = proc([{ start: 0, end: 10, count: 0 }], [0])
  const three = proc([{ start: 0, end: 10, count: 3 }], [0])
  check('two processes covered', blockCovered([zero, three], { start: 0, fnStart: 0 }), true)

  // Function absent in one process: that process is not evaluated, the other decides.
  const absent = proc([{ start: 50, end: 60, count: 9 }], [50])
  check('absent function skipped', blockCountInProcess(absent, { start: 0, fnStart: 0 }), null)
  check('absent uses other process', blockCovered([absent, zero], { start: 0, fnStart: 0 }), false)
  check('absent uses other process positive', blockCovered([absent, three], { start: 0, fnStart: 0 }), true)

  // An outer range that covers the offset does not count for a function that is absent here.
  check('outer ignored when function absent', blockCountInProcess(
    proc([{ start: 0, end: 100, count: 7 }], [0]), { start: 10, fnStart: 10 }), null)

  return checks
}

// ---------- job runner ----------

interface Job {
  name: string
  command: string
  args: string[]
}

interface JobResult {
  name: string
  command: string
  exit: number | null
  signal: string | null
  error: string | null
  seconds: number
  reused: boolean
  processesLoadingBuild: number
}

function runJob(job: Job, v8Root: string, opts: Options): JobResult {
  const dir = path.join(v8Root, job.name)
  fs.mkdirSync(dir, { recursive: true })
  const existing = fs.readdirSync(dir).filter(f => f.endsWith('.json'))
  if (opts.reuse && existing.length > 0) {
    return { name: job.name, command: 'reused', exit: 0, signal: null, error: null, seconds: 0, reused: true, processesLoadingBuild: 0 }
  }
  const started = Date.now()
  const result = spawnSync(job.command, job.args, {
    cwd: PKG,
    env: { ...process.env, NODE_V8_COVERAGE: dir },
    encoding: 'utf8',
    timeout: opts.timeoutMs,
    killSignal: 'SIGTERM',
    maxBuffer: 512 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  return {
    name: job.name,
    command: [job.command, ...job.args].join(' '),
    exit: result.status,
    signal: result.signal,
    error: result.error ? result.error.message : null,
    seconds: (Date.now() - started) / 1000,
    reused: false,
    processesLoadingBuild: 0,
  }
}

// ---------- V8 input and mapping ----------

interface ProcessCoverage {
  file: string
  ranges: (Range & { fn: string; fnStart: number })[]
  fnStarts: Set<number>
}

function loadProcess(file: string): ProcessCoverage | null {
  const json = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    result: { url: string; functions: { functionName: string; ranges: { startOffset: number; endOffset: number; count: number }[] }[] }[]
  }
  const ranges: ProcessCoverage['ranges'] = []
  const fnStarts = new Set<number>()
  for (const entry of json.result) {
    if (entry.url !== BUILD_URL) continue
    for (const fn of entry.functions) {
      if (fn.ranges.length === 0) continue
      const fnStart = fn.ranges[0].startOffset
      fnStarts.add(fnStart)
      for (const r of fn.ranges) {
        ranges.push({ start: r.startOffset, end: r.endOffset, count: r.count, fn: fn.functionName, fnStart })
      }
    }
  }
  return ranges.length > 0 ? { file, ranges, fnStarts } : null
}

function computeLineStarts(text: string): number[] {
  const starts = [0]
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 10) starts.push(i + 1)
  }
  return starts
}

function lineOfOffset(lineStarts: number[], offset: number): { line: number; column: number } {
  let lo = 0
  let hi = lineStarts.length - 1
  while (lo < hi) {
    const mid = (lo + hi + 1) >> 1
    if (lineStarts[mid] <= offset) lo = mid
    else hi = mid - 1
  }
  return { line: lo + 1, column: offset - lineStarts[lo] }
}

function parseChanged(ref: string): Map<string, Set<number>> {
  const diff = spawnSync('git', ['diff', '--relative', '-U0', ref, '--', 'src/mysql-fast', 'src/mysql-fast.ts'], {
    cwd: PKG,
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
  })
  if (diff.status !== 0) throw new Error(`git diff failed: ${diff.stderr}`)
  const changed = new Map<string, Set<number>>()
  let current = ''
  for (const line of diff.stdout.split('\n')) {
    const fileMatch = /^\+\+\+ b\/(.+)$/.exec(line)
    if (fileMatch) {
      current = fileMatch[1]
      continue
    }
    const hunk = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/.exec(line)
    if (hunk && current) {
      const start = Number(hunk[1])
      const count = hunk[2] === undefined ? 1 : Number(hunk[2])
      if (!changed.has(current)) changed.set(current, new Set())
      for (let n = start; n < start + count; n++) changed.get(current)!.add(n)
    }
  }
  return changed
}

function isFastSource(rel: string): boolean {
  return rel === SRC_SINGLE || rel.startsWith(`${SRC_PREFIX}/`)
}

function toAbs(source: string, mapFile: string): string {
  return source.startsWith('file:') ? fileURLToPath(source) : path.resolve(path.dirname(mapFile), source)
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

function sourceLines(cache: Map<string, string[]>, abs: string): string[] {
  let lines = cache.get(abs)
  if (!lines) {
    lines = fs.readFileSync(abs, 'utf8').split('\n')
    cache.set(abs, lines)
  }
  return lines
}

// Reason for an uncovered block, taken from the block's own source line. Lines are 1-based.
// The decline that applies to a block is the p.fail / declineWith call on the block's own source
// line. When that line has no such call, the reason is the condition of the enclosing `if` on the
// same line or on the line above it. Otherwise the answer is "none". Nothing is matched by distance.
function inRangeReason(lines: string[], line: number): { reason: string | null; line: number; source: string } {
  const text = lines[line - 1] ?? ''
  const callOnLine = /\b(?:p\.fail|declineWith)\s*\(/.test(text)
  if (callOnLine) {
    const quoted = /'([^']+)'/.exec(text)
    if (quoted) return { reason: quoted[1], line, source: 'call on block line' }
  }
  const ifPattern = /\bif\s*\((.*)\)\s*(?:return|\{)/
  for (const idx of [line - 1, line - 2]) {
    const m = ifPattern.exec(lines[idx] ?? '')
    if (m) return { reason: m[1].trim(), line: idx + 1, source: 'enclosing if condition' }
  }
  return { reason: null, line, source: 'none' }
}

// ---------- main ----------

interface Block {
  start: number
  end: number
  fnStart: number
  fnName: string
  rel: string
  line: number
  covered: boolean
  coveredIn: number
  evaluatedIn: number
}

function main(): void {
  const opts = parseArgs(process.argv.slice(2))
  if (!fs.existsSync(BUILD) || !fs.existsSync(MAP_FILE)) {
    throw new Error(`missing ${BUILD} or ${MAP_FILE}; run npm run build:mysql first`)
  }
  const checks = selfTest()
  process.stderr.write(`counting-rule self-test: ${checks} checks passed\n`)

  const stamp = new Date().toISOString().replace(/[:.]/g, '-')
  const outDir = path.join(PKG, 'bench-results', 'coverage', stamp)
  const v8Root = opts.v8Root ?? path.join(outDir, 'v8')
  fs.mkdirSync(outDir, { recursive: true })
  fs.mkdirSync(v8Root, { recursive: true })

  const jobs: Job[] = []
  if (!opts.skipDifftests) {
    for (const name of opts.difftests) {
      jobs.push({
        name: `difftest-${name}`,
        command: 'node',
        args: ['--import', 'tsx', `difftest/${name}.mts`, ...(DIFFTEST_ARGS[name] ?? [])],
      })
    }
  }
  if (!opts.skipTests) jobs.push({ name: 'test-only', command: 'npm', args: ['run', 'test:only'] })
  if (!opts.skipRoute) {
    jobs.push({
      name: 'route-report',
      command: 'node',
      args: ['--import', 'tsx', 'bench/route-report.mts', '--out', path.join(outDir, 'route')],
    })
  }

  const jobResults: JobResult[] = []
  for (const job of jobs) {
    const result = runJob(job, v8Root, opts)
    jobResults.push(result)
    const status = result.reused ? 'reused' : `exit ${result.exit ?? result.signal} (${result.seconds.toFixed(1)}s)`
    process.stderr.write(`${job.name}: ${status}\n`)
  }

  const text = fs.readFileSync(BUILD, 'utf8')
  const lineStarts = computeLineStarts(text)
  const mapJson = JSON.parse(fs.readFileSync(MAP_FILE, 'utf8')) as { sources: (string | null)[] }
  const traceMap = new TraceMap(mapJson as ConstructorParameters<typeof TraceMap>[0])
  const srcCache = new Map<string, string[]>()

  const processes: ProcessCoverage[] = []
  const jobDirs = fs.readdirSync(v8Root, { withFileTypes: true }).filter(d => d.isDirectory()).map(d => d.name).sort()
  for (const name of jobDirs) {
    const dir = path.join(v8Root, name)
    const files = fs.readdirSync(dir).filter(f => f.endsWith('.json')).sort()
    const job = jobResults.find(j => j.name === name)
    for (const f of files) {
      const proc = loadProcess(path.join(dir, f))
      if (proc) {
        processes.push(proc)
        if (job) job.processesLoadingBuild++
      }
    }
  }

  // Unique blocks across all processes. Each block is evaluated with the counting rule.
  const blockMap = new Map<string, { start: number; end: number; fnStart: number; fnName: string }>()
  for (const proc of processes) {
    for (const r of proc.ranges) {
      const key = `${r.fnStart}:${r.start}:${r.end}`
      if (!blockMap.has(key)) blockMap.set(key, { start: r.start, end: r.end, fnStart: r.fnStart, fnName: r.fn })
    }
  }

  const changed = parseChanged(opts.ref)
  const blocks: Block[] = []
  const mapped = [...blockMap.values()].map(b => {
    const pos = lineOfOffset(lineStarts, b.start)
    const o = originalPositionFor(traceMap, { line: pos.line, column: pos.column })
    return { b, o }
  }).filter(({ o }) => o.source != null && o.line != null)
  // Innermost counts for every block start, computed once per process (ranges are sorted once per call).
  const queryStarts = mapped.map(({ b }) => b.start)
  const countsByProc = processes.map(proc => innermostCounts(proc.ranges, queryStarts))
  mapped.forEach(({ b, o }, i) => {
    const abs = toAbs(o.source!, MAP_FILE)
    const rel = path.relative(PKG, abs)
    if (!isFastSource(rel)) return
    // Count each process that has the block's function, using the innermost rule inside that process.
    let evaluatedIn = 0
    let coveredIn = 0
    processes.forEach((proc, pi) => {
      if (!proc.fnStarts.has(b.fnStart)) return
      evaluatedIn++
      const c = countsByProc[pi][i]
      if (c !== null && c > 0) coveredIn++
    })
    blocks.push({
      start: b.start, end: b.end, fnStart: b.fnStart, fnName: b.fnName, rel,
      line: o.line!, covered: coveredIn > 0, coveredIn, evaluatedIn,
    })
  })

  // Line rule: a line is covered when any block starting on it is covered.
  interface FileStats { lines: Map<number, boolean>; blocks: number; blocksCovered: number }
  const fileStats = new Map<string, FileStats>()
  for (const b of blocks) {
    const st = fileStats.get(b.rel) ?? { lines: new Map<number, boolean>(), blocks: 0, blocksCovered: 0 }
    fileStats.set(b.rel, st)
    st.blocks++
    if (b.covered) st.blocksCovered++
    st.lines.set(b.line, (st.lines.get(b.line) ?? false) || b.covered)
  }

  const changedBlocks = blocks.filter(b => changed.get(b.rel)?.has(b.line))
  const uncoveredChanged = changedBlocks.filter(b => !b.covered).map(b => {
    const fnPos = lineOfOffset(lineStarts, b.fnStart)
    const fnOrig = originalPositionFor(traceMap, { line: fnPos.line, column: fnPos.column })
    const lines = sourceLines(srcCache, path.join(PKG, b.rel))
    const reason = inRangeReason(lines, b.line)
    return {
      file: b.rel,
      line: b.line,
      start: b.start,
      end: b.end,
      enclosingFunction: b.fnName || '(anonymous)',
      enclosingFunctionLine: fnOrig.line ?? null,
      inRangeReason: reason.reason,
      inRangeReasonLine: reason.line,
      inRangeReasonSource: reason.source,
      evaluatedIn: b.evaluatedIn,
    }
  })

  // Source-map validation: identifiers of length >= 4 that are not JS keywords. The same identifier
  // must appear as a whole word on the mapped original line.
  const rand = mulberry32(20260619)
  const decoded = decodedMappings(traceMap) as unknown as number[][][]
  const candidates: { genLine: number; genCol: number; srcAbs: string; srcLine: number; genId: string }[] = []
  decoded.forEach((segments, lineIdx) => {
    const lineStart = lineStarts[lineIdx]
    const lineEnd = lineStarts[lineIdx + 1] ?? text.length
    const lineText = text.slice(lineStart, lineEnd)
    for (const seg of segments) {
      if (seg.length < 4) continue
      const source = mapJson.sources[seg[1]]
      if (source == null) continue
      const abs = toAbs(source, MAP_FILE)
      const rel = path.relative(PKG, abs)
      if (!isFastSource(rel)) continue
      const col = seg[0]
      const before = col > 0 ? lineText[col - 1] : ''
      if (/[\w$]/.test(before)) continue
      const id = /^[A-Za-z_$][\w$]*/.exec(lineText.slice(col))
      if (!id || id[0].length < 4 || JS_KEYWORDS.has(id[0])) continue
      candidates.push({ genLine: lineIdx + 1, genCol: col, srcAbs: abs, srcLine: seg[2], genId: id[0] })
    }
  })
  const pool = [...candidates]
  const sample: { candidate: typeof candidates[number]; pass: boolean; origText: string }[] = []
  while (sample.length < opts.samples && pool.length > 0) {
    const idx = Math.floor(rand() * pool.length)
    const [c] = pool.splice(idx, 1)
    const origText = sourceLines(srcCache, c.srcAbs)[c.srcLine] ?? ''
    const wordRe = new RegExp(`(^|[^\\w$])${c.genId.replace(/\$/g, '\\$')}($|[^\\w$])`)
    sample.push({ candidate: c, pass: wordRe.test(origText), origText })
  }
  const sourcesMissing = mapJson.sources
    .filter((s): s is string => s != null)
    .filter(s => !fs.existsSync(toAbs(s, MAP_FILE)))
  const validation = {
    candidates: candidates.length,
    samples: sample.length,
    pass: sample.filter(s => s.pass).length,
    fail: sample.filter(s => !s.pass).length,
    sourcesReferenced: mapJson.sources.filter(s => s != null).length,
    sourcesMissing,
    sampleDetail: sample.map(s => ({
      generated: `${BUILD}:${s.candidate.genLine}:${s.candidate.genCol + 1}`,
      identifier: s.candidate.genId,
      original: `${path.relative(PKG, s.candidate.srcAbs)}:${s.candidate.srcLine + 1}`,
      pass: s.pass,
    })),
  }

  // Per-file rows.
  const fileRows = [...fileStats.entries()].sort((a, b) => a[0].localeCompare(b[0])).map(([rel, s]) => {
    const lineVals = [...s.lines.values()]
    const changedLines = changed.get(rel) ?? new Set<number>()
    const execChanged = [...s.lines.keys()].filter(l => changedLines.has(l))
    const changedBlockRows = changedBlocks.filter(b => b.rel === rel)
    return {
      file: rel,
      linesCovered: lineVals.filter(Boolean).length,
      linesTotal: lineVals.length,
      blocksCovered: s.blocksCovered,
      blocksTotal: s.blocks,
      changedLinesCovered: execChanged.filter(l => s.lines.get(l)).length,
      changedLinesTotal: execChanged.length,
      changedBlocksCovered: changedBlockRows.filter(b => b.covered).length,
      changedBlocksTotal: changedBlockRows.length,
    }
  })
  const totals = fileRows.reduce((acc, r) => ({
    linesCovered: acc.linesCovered + r.linesCovered,
    linesTotal: acc.linesTotal + r.linesTotal,
    blocksCovered: acc.blocksCovered + r.blocksCovered,
    blocksTotal: acc.blocksTotal + r.blocksTotal,
    changedLinesCovered: acc.changedLinesCovered + r.changedLinesCovered,
    changedLinesTotal: acc.changedLinesTotal + r.changedLinesTotal,
    changedBlocksCovered: acc.changedBlocksCovered + r.changedBlocksCovered,
    changedBlocksTotal: acc.changedBlocksTotal + r.changedBlocksTotal,
  }), {
    linesCovered: 0, linesTotal: 0, blocksCovered: 0, blocksTotal: 0,
    changedLinesCovered: 0, changedLinesTotal: 0, changedBlocksCovered: 0, changedBlocksTotal: 0,
  })

  // Optional explanation of the ranges that decide the blocks on one source line.
  let explain: Report['explain'] = null
  if (opts.explain) {
    const { file, line } = opts.explain
    const rows = blocks.filter(b => b.rel === file && b.line === line)
    explain = {
      file, line,
      blocks: rows.map(b => ({
        start: b.start, end: b.end, fn: b.fnName, covered: b.covered,
        perProcess: processes.filter(p => p.fnStarts.has(b.fnStart)).map(p => ({
          file: path.basename(p.file),
          count: innermostCounts(p.ranges, [b.start])[0],
          containing: p.ranges
            .filter(r => r.start <= b.start && b.start < r.end && r.fnStart === b.fnStart)
            .sort((x, y) => (y.end - y.start) - (x.end - x.start))
            .map(r => ({ start: r.start, end: r.end, count: r.count })),
        })),
      })),
    }
  }

  const report: Report = {
    generatedAt: new Date().toISOString(),
    build: { file: BUILD, sha256: createHash('sha256').update(text).digest('hex') },
    ref: opts.ref,
    rule: 'innermost range per process; covered when any process that has the function has count > 0 at the block start',
    selfTestChecks: checks,
    jobs: jobResults,
    processesLoadingBuild: processes.length,
    totals,
    files: fileRows,
    changedBlocks: {
      total: changedBlocks.length,
      covered: changedBlocks.filter(b => b.covered).length,
    },
    uncoveredChanged,
    validation,
    explain,
  }
  fs.writeFileSync(path.join(outDir, 'report.json'), `${JSON.stringify(report, null, 2)}\n`)
  fs.writeFileSync(path.join(outDir, 'report.md'), renderMarkdown(report))
  process.stdout.write(`${path.join(outDir, 'report.md')}\n`)
}

interface Report {
  generatedAt: string
  build: { file: string; sha256: string }
  ref: string
  rule: string
  selfTestChecks: number
  jobs: JobResult[]
  processesLoadingBuild: number
  totals: Record<string, number>
  files: Record<string, string | number>[]
  changedBlocks: { total: number; covered: number }
  uncoveredChanged: { file: string; line: number; start: number; end: number; enclosingFunction: string; enclosingFunctionLine: number | null; inRangeReason: string | null; inRangeReasonLine: number | null; inRangeReasonSource: string; evaluatedIn: number }[]
  validation: { candidates: number; samples: number; pass: number; fail: number; sourcesReferenced: number; sourcesMissing: string[]; sampleDetail: { generated: string; identifier: string; original: string; pass: boolean }[] }
  explain: {
    file: string
    line: number
    blocks: {
      start: number; end: number; fn: string; covered: boolean
      perProcess: { file: string; count: number | null; containing: { start: number; end: number; count: number }[] }[]
    }[]
  } | null
}

function renderMarkdown(r: Report): string {
  const out: string[] = []
  out.push('# Fast MySQL coverage', '')
  out.push(`Generated ${r.generatedAt}. Bundle: \`${r.build.file}\` (sha256 ${r.build.sha256.slice(0, 12)}). Changed since \`${r.ref}\`.`, '')
  out.push(`Counting rule: ${r.rule}. Self-test: ${r.selfTestChecks} synthetic checks passed.`, '')
  out.push(`Processes that loaded the bundle: ${r.processesLoadingBuild}.`, '')
  out.push('## Runs', '', '| Job | Exit | Seconds | Processes loading build |', '| --- | --- | --- | --- |')
  for (const j of r.jobs) {
    const exit = j.reused ? 'reused' : String(j.exit ?? j.signal)
    out.push(`| ${j.name} | ${exit} | ${j.seconds.toFixed(1)} | ${j.processesLoadingBuild} |`)
  }
  const t = r.totals
  out.push('', '## Totals', '', '| Measure | Covered | Total |', '| --- | --- | --- |')
  out.push(`| Lines | ${t.linesCovered} | ${t.linesTotal} |`)
  out.push(`| Blocks | ${t.blocksCovered} | ${t.blocksTotal} |`)
  out.push(`| Changed lines | ${t.changedLinesCovered} | ${t.changedLinesTotal} |`)
  out.push(`| Changed blocks | ${t.changedBlocksCovered} | ${t.changedBlocksTotal} |`)
  out.push('', '## Per file', '', '| File | Lines | Blocks | Changed lines | Changed blocks |', '| --- | --- | --- | --- | --- |')
  for (const f of r.files) {
    out.push(`| ${f.file} | ${f.linesCovered}/${f.linesTotal} | ${f.blocksCovered}/${f.blocksTotal} | ${f.changedLinesCovered}/${f.changedLinesTotal} | ${f.changedBlocksCovered}/${f.changedBlocksTotal} |`)
  }
  out.push('', '## Uncovered changed blocks', '')
  if (r.uncoveredChanged.length === 0) out.push('None.')
  else {
    out.push('| File:line | Start-end | Enclosing function | Evaluated in | Nearest decline reason |', '| --- | --- | --- | --- | --- |')
    for (const u of r.uncoveredChanged) {
      const reason = u.inRangeReason ? `\`${u.inRangeReason}\` (line ${u.inRangeReasonLine}, ${u.inRangeReasonSource})` : 'none'
      out.push(`| ${u.file}:${u.line} | ${u.start}-${u.end} | ${u.enclosingFunction} (fn line ${u.enclosingFunctionLine ?? '?'}) | ${u.evaluatedIn} | ${reason} |`)
    }
  }
  if (r.explain) {
    out.push('', `## Explain ${r.explain.file}:${r.explain.line}`, '')
    for (const b of r.explain.blocks) {
      out.push(`Block ${b.start}-${b.end} in ${b.fn || '(anonymous)'}: covered ${b.covered}.`, '')
      for (const p of b.perProcess) {
        out.push(`- ${p.file}: count at start ${p.count}. Containing ranges (largest first): ${p.containing.map(c => `${c.start}-${c.end}=${c.count}`).join(', ') || 'none'}`)
      }
      out.push('')
    }
  }
  const v = r.validation
  out.push('', '## Source map validation', '')
  out.push(`Candidates: generated identifiers of length >= 4, not JS keywords, at a token start, on fast files: ${v.candidates}. Samples: ${v.samples}. Pass: ${v.pass}. Fail: ${v.fail}.`)
  out.push(`Sources referenced by the map: ${v.sourcesReferenced}. Missing on disk: ${v.sourcesMissing.length}${v.sourcesMissing.length ? ` (${v.sourcesMissing.join(', ')})` : ''}.`, '')
  out.push('| Generated | Identifier | Original | Result |', '| --- | --- | --- | --- |')
  for (const s of v.sampleDetail) out.push(`| ${s.generated} | ${s.identifier} | ${s.original} | ${s.pass ? 'pass' : 'fail'} |`)
  return `${out.join('\n')}\n`
}

main()

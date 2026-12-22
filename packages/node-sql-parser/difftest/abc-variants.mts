// T28 section 3: diagnostic variants of the MySQL fast path.
//   A  current lazy TokenStream, bundled unmodified from src/ (control)
//   B  replay at the scanner boundary: each stream reads the tokens and terminal event that the
//      original lazy stream produced for the same occurrence (recorded outside timing)
//   C  preloaded stream: the recorded token prefix is copied into the buffer up front, and the
//      terminal event is applied only when the parser asks for the index past the prefix
//
// Driver:  npx tsx difftest/abc-variants.mts
// Worker (spawned by the driver, one fresh process per measurement):
//   --worker time   --variant <A|B|C>
//   --worker verify
//
// Nothing here touches src/, build/ or the existing difftest files. Copies and bundles are written
// only under bench-results/t28/variants/. Timing calls tryFast on the trimmed frozen-hit SQL with
// { includeLocations: false }, which is the fast-path cost of a hit. It does not include the Peggy
// wrapper, so the numbers are fast-path estimates, not parser throughput.

import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { PKG_DIR } from './build-candidate.mts';

interface ManifestModule {
  readFrozenIdentity: () => { identitySha256: string };
  assertManifestIdentity: (sha: string) => { identitySha256: string, inputs: { id: string, sql: string }[] };
}

type Opts = { includeLocations: boolean };
type Log = { tokens: unknown[], term: null | { kind: 'end' } | { kind: 'fail', reason: string, pos: number | null, token: string | null } };
type FastMod = {
  tryFast: (sql: string, opts: Opts, diag?: Record<string, unknown>) => unknown,
  UNSUPPORTED: symbol,
  replayQueue?: Log[],
};
type RecorderMod = FastMod & { takeRecords: () => Log[] };
type TraceMod = FastMod & { traceBegin: () => void, traceEnd: () => string };

const SELF = fileURLToPath(import.meta.url);
const T28_DIR = path.join(PKG_DIR, 'bench-results', 't28');
const VAR_DIR = path.join(T28_DIR, 'variants');
const SRC_DIR = path.join(PKG_DIR, 'src');
const SUBSETS_PATH = path.join(T28_DIR, 'subsets.json');
const RESULT_PATH = path.join(T28_DIR, 'abc-variants.json');
const LOG_PATH = path.join(T28_DIR, 'abc-variants.log');
const CONTROL_BUILD = path.join(T28_DIR, 'control.mjs');
const CONTROL_SHA256 = 'f8dc8543637b29c6a16a5eba1c5654f37a42c383ff56ec16e3a0a635eea04827';
const OPTS: Opts = { includeLocations: false };
const WARMUP_PASSES = 3;
const SAMPLES = 5;
const MIN_SAMPLE_MS = 500;
const WORKER_TIMEOUT_MS = 240000;
const VARIANTS = ['A', 'B', 'C'] as const;
type Variant = typeof VARIANTS[number];

const sha256 = (text: string | Buffer): string => createHash('sha256').update(text).digest('hex');
const sha256File = (file: string): string => sha256(readFileSync(file));
const J = (value: string): string => JSON.stringify(value);

// Key-order and undefined preserving encoder (same scheme as difftest/b1.mts).
function encode(value: unknown): string {
  if (value === undefined) return '"<undefined>"';
  if (value === null) return 'null';
  if (typeof value === 'bigint') return `{"$bigint":"${value.toString()}"}`;
  if (typeof value === 'number') {
    if (Object.is(value, -0)) return '{"$num":"-0"}';
    return `{"$num":${JSON.stringify(String(value))}}`;
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return `[${value.map(encode).join(',')}]`;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    return `{${Object.keys(obj).map((key) => `${J(key)}:${encode(obj[key])}`).join(',')}}`;
  }
  return `"<${typeof value}>"`;
}

async function loadManifest(): Promise<ManifestModule> {
  return (await import(pathToFileURL(path.join(PKG_DIR, 'bench/manifest.mjs')).href)) as ManifestModule;
}

function frozenManifest(manifestMod: ManifestModule) {
  const frozen = manifestMod.readFrozenIdentity();
  const manifest = manifestMod.assertManifestIdentity(frozen.identitySha256);
  const freeze = JSON.parse(readFileSync(SUBSETS_PATH, 'utf8')) as {
    manifestIdentitySha256: string, hits: string[], declines: string[],
  };
  if (freeze.manifestIdentitySha256 !== manifest.identitySha256) throw new Error('subsets.json is for another manifest');
  return { manifest, freeze };
}

// ---------------------------------------------------------------------------------------------
// Source variants and bundles (driver only)
// ---------------------------------------------------------------------------------------------

const ORIGINAL_TOKENS = readFileSync(path.join(SRC_DIR, 'mysql-fast', 'tokens.ts'), 'utf8');
const LAZY_MARK = '// Lazy token source.';
const HEAD = ORIGINAL_TOKENS.slice(0, ORIGINAL_TOKENS.indexOf(LAZY_MARK));
const CONSTRUCTOR_OLD = '  constructor(input: string) {\n    this.input = input\n  }';

const QUEUE_TS = `import type { Token, DeclineInfo } from './scanner'

// T28 diagnostic only. One recorded stream: the tokens the lazy scanner produced, in order, and the
// terminal event it reached (end of input, or a scan failure with its details). term is null when
// the original stream never reached the end.
export type RecordedTerm = { kind: 'end' } | { kind: 'fail', reason: string, pos: number | null, token: string | null }
export interface RecordedStream { tokens: Token[], term: RecordedTerm | null }
export const replayQueue: RecordedStream[] = []
export const t28Created: unknown[] = []
export type T28Declines = DeclineInfo
`;

const REPLAY_B_CLASS = `// T28 diagnostic (variant B): replays the recorded tokens and terminal event of one occurrence.
export class TokenStream {
  private readonly buffer: Token[] = []
  private readonly rec: RecordedStream
  private recPos = 0
  private done = false
  failed: DeclineInfo | null = null

  constructor(_input: string) {
    const rec = replayQueue.shift()
    if (rec === undefined) throw new Error('t28: replay queue is empty')
    this.rec = rec
  }

  at(index: number): Token | undefined {
    if (index < this.buffer.length) return this.buffer[index]
    while (this.buffer.length <= index && !this.done) {
      if (this.recPos < this.rec.tokens.length) {
        this.buffer.push(this.rec.tokens[this.recPos] as Token)
        this.recPos += 1
      } else {
        const term = this.rec.term
        if (term === null) throw new Error('t28: replay ran past the recorded prefix')
        this.done = true
        if (term.kind === 'fail') this.failed = { reason: term.reason, pos: term.pos, token: term.token }
      }
    }
    return this.buffer[index]
  }
}
`;

const PRELOAD_C_CLASS = `// T28 diagnostic (variant C): the recorded prefix is in the buffer up front. The terminal event is
// applied only when the parser asks for an index past the prefix, as the lazy stream does.
export class TokenStream {
  private readonly buffer: Token[]
  private readonly term: RecordedTerm | null
  private done = false
  failed: DeclineInfo | null = null

  constructor(_input: string) {
    const rec = replayQueue.shift()
    if (rec === undefined) throw new Error('t28: replay queue is empty')
    this.buffer = rec.tokens.slice() as Token[]
    this.term = rec.term
  }

  at(index: number): Token | undefined {
    if (index < this.buffer.length) return this.buffer[index]
    if (!this.done) {
      if (this.term === null) throw new Error('t28: preloaded prefix exhausted')
      this.done = true
      if (this.term.kind === 'fail') this.failed = { reason: this.term.reason, pos: this.term.pos, token: this.term.token }
    }
    return undefined
  }
}
`;

function writeCopy(name: 'R' | 'B' | 'C'): string {
  const dir = path.join(VAR_DIR, `src-${name}`);
  mkdirSync(path.join(dir, 'mysql-fast'), { recursive: true });
  cpSync(path.join(SRC_DIR, 'mysql-fast.ts'), path.join(dir, 'mysql-fast.ts'));
  cpSync(path.join(SRC_DIR, 'mysql-fast'), path.join(dir, 'mysql-fast'), { recursive: true });
  writeFileSync(path.join(dir, 'mysql-fast', 't28-queue.ts'), QUEUE_TS);
  let tokens: string;
  if (name === 'R') {
    // Recorder: the original lazy stream, plus a constructor hook that lists the streams created.
    if (ORIGINAL_TOKENS.split(CONSTRUCTOR_OLD).length !== 2) throw new Error('tokens.ts constructor not found once');
    tokens = `import { t28Created } from './t28-queue'\n${ORIGINAL_TOKENS.replace(CONSTRUCTOR_OLD, '  constructor(input: string) {\n    this.input = input\n    t28Created.push(this)\n  }')}`;
  } else {
    const headWithQueue = `import { replayQueue } from './t28-queue'\nimport type { RecordedStream, RecordedTerm } from './t28-queue'\n${HEAD}`;
    tokens = `${headWithQueue}${name === 'B' ? REPLAY_B_CLASS : PRELOAD_C_CLASS}`;
  }
  writeFileSync(path.join(dir, 'mysql-fast', 'tokens.ts'), tokens);
  return dir;
}

function libOf(dir: string) {
  return {
    fast: path.join(dir, 'mysql-fast.ts'),
    tokens: path.join(dir, 'mysql-fast', 'tokens.ts'),
    queue: path.join(dir, 'mysql-fast', 't28-queue.ts'),
  };
}

// Timing entry: the fast path only. Queue export is present for B and C.
function timingEntry(dir: string, withQueue: boolean): string {
  const lib = libOf(dir);
  return [
    `export { tryFast, UNSUPPORTED } from ${J(lib.fast)};`,
    withQueue ? `export { replayQueue } from ${J(lib.queue)};` : '',
  ].join('\n');
}

// Verify entry: records each access to a stream, the token it returns and the failure state visible
// at that moment. The digest of the trace shows where a scan failure becomes visible.
function traceEntry(dir: string, withQueue: boolean): string {
  const lib = libOf(dir);
  return `
import { tryFast, UNSUPPORTED } from ${J(lib.fast)};
import { TokenStream } from ${J(lib.tokens)};
let ids = new WeakMap();
let nextId = 0;
let trace = [];
const origAt = TokenStream.prototype.at;
TokenStream.prototype.at = function (index) {
  let id = ids.get(this);
  if (id === undefined) { id = nextId; nextId += 1; ids.set(this, id); }
  const token = origAt.call(this, index);
  trace.push(JSON.stringify([id, index, token === undefined ? null : token, this.failed]));
  return token;
};
export function traceBegin() { ids = new WeakMap(); nextId = 0; trace = []; }
export function traceEnd() { return trace.join('\\n'); }
export { tryFast, UNSUPPORTED };
${withQueue ? `export { replayQueue } from ${J(lib.queue)};` : ''}
`;
}

// Recorder entry: logs the tokens each stream lexes and its terminal event, per stream.
function recorderEntry(dir: string): string {
  const lib = libOf(dir);
  return `
import { tryFast, UNSUPPORTED } from ${J(lib.fast)};
import { TokenStream } from ${J(lib.tokens)};
import { t28Created } from ${J(lib.queue)};
const logs = new WeakMap();
const origAt = TokenStream.prototype.at;
TokenStream.prototype.at = function (index) {
  let log = logs.get(this);
  if (log === undefined) { log = { tokens: [], term: null }; logs.set(this, log); }
  const before = this.buffer.length;
  const token = origAt.call(this, index);
  for (let i = before; i < this.buffer.length; i += 1) log.tokens.push(this.buffer[i]);
  if (log.term === null && this.done) {
    log.term = this.failed === null
      ? { kind: 'end' }
      : { kind: 'fail', reason: this.failed.reason, pos: this.failed.pos, token: this.failed.token };
  }
  return token;
};
export function takeRecords() {
  return t28Created.splice(0).map((s) => logs.get(s) ?? { tokens: [], term: null });
}
export { tryFast, UNSUPPORTED };
`;
}

async function bundle(name: string, contents: string, resolveDir: string): Promise<string> {
  const require = createRequire(path.join(PKG_DIR, 'package.json'));
  const esbuild = require('esbuild') as typeof import('esbuild');
  const outfile = path.join(VAR_DIR, `${name}.mjs`);
  await esbuild.build({
    stdin: { contents, resolveDir, sourcefile: `${name}-entry.ts`, loader: 'ts' },
    bundle: true,
    format: 'esm',
    platform: 'node',
    target: 'node24',
    outfile,
    logLevel: 'warning',
  });
  return outfile;
}

// ---------------------------------------------------------------------------------------------
// Worker: timing (one variant per fresh process)
// ---------------------------------------------------------------------------------------------

async function timeWorker(variant: Variant): Promise<void> {
  const manifestMod = await loadManifest();
  const { manifest, freeze } = frozenManifest(manifestMod);
  const sqlById = new Map(manifest.inputs.map((input) => [input.id, input.sql]));
  const sqls = freeze.hits.map((id) => {
    const sql = sqlById.get(id);
    if (sql === undefined) throw new Error(`id not in manifest: ${id}`);
    return sql.trim();
  });

  // Recording happens outside timing. Only the hit occurrences are recorded.
  let recs: Log[][] | null = null;
  if (variant !== 'A') {
    const rec = (await import(pathToFileURL(path.join(VAR_DIR, 'R.mjs')).href)) as RecorderMod;
    rec.takeRecords();
    recs = sqls.map((sql) => {
      const result = rec.tryFast(sql, OPTS);
      if (result === rec.UNSUPPORTED) throw new Error('recorder declined a frozen hit');
      return rec.takeRecords();
    });
  }

  const mod = (await import(pathToFileURL(path.join(VAR_DIR, `${variant}.mjs`)).href)) as FastMod;
  const bundleSha256 = sha256File(path.join(VAR_DIR, `${variant}.mjs`));
  let errors = 0;
  const sweep = (): void => {
    if (recs === null) {
      for (const sql of sqls) if (mod.tryFast(sql, { ...OPTS }) === mod.UNSUPPORTED) errors += 1;
      return;
    }
    const queue = mod.replayQueue as Log[];
    for (let i = 0; i < sqls.length; i += 1) {
      queue.length = 0;
      for (const log of recs[i] as Log[]) queue.push(log);
      if (mod.tryFast(sqls[i] as string, { ...OPTS }) === mod.UNSUPPORTED) errors += 1;
      if (queue.length !== 0) errors += 1;
    }
  };

  const now = (): number => Number(process.hrtime.bigint()) / 1e6;
  for (let w = 0; w < WARMUP_PASSES; w += 1) sweep();

  const samples: number[] = [];
  for (let s = 0; s < SAMPLES; s += 1) {
    let passes = 0;
    const start = now();
    let elapsed = 0;
    do {
      sweep();
      passes += 1;
      elapsed = now() - start;
    } while (elapsed < MIN_SAMPLE_MS);
    samples.push(elapsed / passes);
  }
  const sorted = [...samples].sort((x, y) => x - y);
  console.log(JSON.stringify({
    variant,
    calls: sqls.length,
    bundleSha256,
    warmupPasses: WARMUP_PASSES,
    samplesMsPerPass: samples,
    medianMsPerPass: sorted[Math.floor(sorted.length / 2)],
    errors,
  }));
}

// ---------------------------------------------------------------------------------------------
// Worker: verification (outside timing)
// ---------------------------------------------------------------------------------------------

// Visits every object reachable from a returned tree, each once.
function walkObjects(root: unknown, visit: (node: object) => void): void {
  const seen = new WeakSet<object>();
  const stack: unknown[] = [root];
  while (stack.length > 0) {
    const value = stack.pop();
    if (value === null || typeof value !== 'object' || seen.has(value)) continue;
    seen.add(value);
    visit(value);
    for (const child of Object.values(value)) stack.push(child);
  }
}

function sharingCounts(results: unknown[], tokenObjects: WeakSet<object>) {
  const owner = new WeakMap<object, number>();
  let crossOccurrence = 0;
  let recordedTokenInTree = 0;
  results.forEach((tree, occurrence) => {
    walkObjects(tree, (node) => {
      if (tokenObjects.has(node)) recordedTokenInTree += 1;
      const previous = owner.get(node);
      if (previous === undefined) owner.set(node, occurrence);
      else if (previous !== occurrence) crossOccurrence += 1;
    });
  });
  return { objectsReusedAcrossOccurrences: crossOccurrence, recordedTokenObjectsInTrees: recordedTokenInTree };
}

async function verifyWorker(): Promise<void> {
  const manifestMod = await loadManifest();
  const { manifest, freeze } = frozenManifest(manifestMod);
  const inputs = manifest.inputs;
  const hitSet = new Set(freeze.hits);
  const declineSet = new Set(freeze.declines);

  const rec = (await import(pathToFileURL(path.join(VAR_DIR, 'R.mjs')).href)) as RecorderMod;
  rec.takeRecords();
  const recordings: { id: string, logs: Log[], declined: boolean, reason: unknown }[] = [];
  for (const input of inputs) {
    const diag: Record<string, unknown> = {};
    const result = rec.tryFast(input.sql.trim(), { ...OPTS }, diag);
    const declined = result === rec.UNSUPPORTED;
    recordings.push({
      id: input.id,
      logs: rec.takeRecords(),
      declined,
      reason: declined ? diag : null,
    });
  }
  const classificationMatches = recordings.every((r) => (r.declined ? declineSet.has(r.id) : hitSet.has(r.id)))
    && recordings.filter((r) => r.declined).length === declineSet.size;

  const tokenObjects = new WeakSet<object>();
  for (const r of recordings) {
    for (const log of r.logs) {
      for (const token of log.tokens) {
        const t = token as Record<string, unknown>;
        tokenObjects.add(t);
        if (t.parts !== undefined) tokenObjects.add(t.parts as object);
        if (Array.isArray(t.members)) tokenObjects.add(t.members);
      }
    }
  }

  const logDigestBefore = sha256(encode(recordings.map((r) => r.logs)));

  const runVariant = async (name: Variant) => {
    const mod = (await import(pathToFileURL(path.join(VAR_DIR, `${name}-trace.mjs`)).href)) as TraceMod;
    const resultDigests: string[] = [];
    const traceDigests: string[] = [];
    const results: unknown[] = [];
    const declineReasons: (string | null)[] = [];
    for (const [i, r] of recordings.entries()) {
      if (name !== 'A') {
        const queue = mod.replayQueue as Log[];
        queue.length = 0;
        for (const log of r.logs) queue.push(log);
      }
      mod.traceBegin();
      const diag: Record<string, unknown> = {};
      const sql = (inputs[i] as { sql: string }).sql;
      const result = mod.tryFast(sql.trim(), { ...OPTS }, diag);
      const trace = mod.traceEnd();
      const declined = result === mod.UNSUPPORTED;
      resultDigests.push(sha256(encode({ result: declined ? 'UNSUPPORTED' : result, diag: declined ? diag : null })));
      traceDigests.push(sha256(trace));
      declineReasons.push(declined ? JSON.stringify(diag) : null);
      if (!declined) results.push(result);
    }
    return { resultDigests, traceDigests, declineReasons, sharing: sharingCounts(results, tokenObjects), results: results.length };
  };

  const runs: Record<string, Awaited<ReturnType<typeof runVariant>>> = {};
  // Snapshot digests of the replay logs before and after the replay variants run.
  runs.A = await runVariant('A');
  runs.B = await runVariant('B');
  runs.C = await runVariant('C');
  const logDigestAfter = sha256(encode(recordings.map((r) => r.logs)));

  const compare = (other: Variant) => {
    const a = runs.A as NonNullable<typeof runs.A>;
    const o = runs[other] as NonNullable<typeof runs.A>;
    const differing = (x: (string | null)[], y: (string | null)[]): string[] =>
      recordings.filter((_, i) => x[i] !== y[i]).slice(0, 5).map((r) => r.id);
    const count = (x: (string | null)[], y: (string | null)[]): number =>
      recordings.filter((_, i) => x[i] !== y[i]).length;
    return {
      resultMismatches: count(a.resultDigests, o.resultDigests),
      traceMismatches: count(a.traceDigests, o.traceDigests),
      declineReasonMismatches: count(a.declineReasons, o.declineReasons),
      firstMismatches: {
        result: differing(a.resultDigests, o.resultDigests),
        trace: differing(a.traceDigests, o.traceDigests),
        decline: differing(a.declineReasons, o.declineReasons),
      },
    };
  };

  const declineReasonCounts: Record<string, number> = {};
  recordings.forEach((r) => {
    if (!r.declined) return;
    const key = String((r.reason as { reason?: string }).reason ?? 'unknown');
    declineReasonCounts[key] = (declineReasonCounts[key] ?? 0) + 1;
  });

  console.log(JSON.stringify({
    occurrences: recordings.length,
    frozenHits: freeze.hits.length,
    frozenDeclines: freeze.declines.length,
    classificationMatchesFrozen: classificationMatches,
    recordedDeclineReasons: declineReasonCounts,
    comparedToA: { B: compare('B'), C: compare('C') },
    replayLogsUnchanged: logDigestBefore === logDigestAfter,
    sharing: { A: runs.A?.sharing, B: runs.B?.sharing, C: runs.C?.sharing },
    resultCount: { A: runs.A?.results, B: runs.B?.results, C: runs.C?.results },
  }));
}

// ---------------------------------------------------------------------------------------------
// Driver
// ---------------------------------------------------------------------------------------------

interface TimingRun { repeat: number, position: number, variant: Variant, medianMsPerPass: number, samplesMsPerPass: number[], errors: number, bundleSha256: string }

async function driverMain(): Promise<void> {
  const log: string[] = [];
  const say = (line: string): void => { log.push(line); console.error(line); };

  const manifestMod = await loadManifest();
  const { manifest, freeze } = frozenManifest(manifestMod);
  const controlSha = sha256File(CONTROL_BUILD);
  if (controlSha !== CONTROL_SHA256) throw new Error(`control sha256 ${controlSha} != expected`);

  rmSync(VAR_DIR, { recursive: true, force: true });
  mkdirSync(VAR_DIR, { recursive: true });
  const rDir = writeCopy('R');
  const bDir = writeCopy('B');
  const cDir = writeCopy('C');
  say(`copies written under ${path.relative(PKG_DIR, VAR_DIR)}`);

  await bundle('R', recorderEntry(rDir), rDir);
  await bundle('A', timingEntry(SRC_DIR, false), SRC_DIR);
  await bundle('B', timingEntry(bDir, true), bDir);
  await bundle('C', timingEntry(cDir, true), cDir);
  await bundle('A-trace', traceEntry(SRC_DIR, false), SRC_DIR);
  await bundle('B-trace', traceEntry(bDir, true), bDir);
  await bundle('C-trace', traceEntry(cDir, true), cDir);
  const bundleShas = Object.fromEntries(['A', 'B', 'C', 'R'].map((n) => [n, sha256File(path.join(VAR_DIR, `${n}.mjs`))]));
  say(`bundles built: ${JSON.stringify(bundleShas)}`);

  const worker = (args: string[], timeout: number): string => execFileSync(
    process.execPath,
    ['--import', 'tsx', SELF, '--worker', ...args],
    { cwd: PKG_DIR, encoding: 'utf8', timeout, maxBuffer: 64 * 1024 * 1024 },
  );

  const verifyOut = worker(['verify'], WORKER_TIMEOUT_MS);
  const verify = JSON.parse(verifyOut.trim().split('\n').pop() ?? '{}') as Record<string, unknown>;
  say(`verify: ${JSON.stringify(verify)}`);

  const runs: TimingRun[] = [];
  for (const repeat of [0, 1]) {
    const order: Variant[] = repeat === 0 ? ['A', 'B', 'C'] : ['C', 'B', 'A'];
    order.forEach((variant, position) => {
      const out = JSON.parse(worker(['time', '--variant', variant], WORKER_TIMEOUT_MS).trim().split('\n').pop() ?? '{}') as {
        medianMsPerPass: number, samplesMsPerPass: number[], errors: number, bundleSha256: string,
      };
      if (out.errors !== 0) throw new Error(`variant ${variant} had ${out.errors} errors`);
      runs.push({ repeat, position, variant, ...out });
      say(`repeat ${repeat} pos ${position} ${variant}: ${out.medianMsPerPass.toFixed(2)} ms/pass`);
    });
  }

  const meanOf = (variant: Variant): number => {
    const vals = [0, 1].map((r) => runs.find((run) => run.repeat === r && run.variant === variant)?.medianMsPerPass ?? NaN);
    return (vals[0] + vals[1]) / 2;
  };
  const diffs = (x: Variant, y: Variant) => [0, 1].map((r) => {
    const xv = runs.find((run) => run.repeat === r && run.variant === x)?.medianMsPerPass ?? NaN;
    const yv = runs.find((run) => run.repeat === r && run.variant === y)?.medianMsPerPass ?? NaN;
    return xv - yv;
  });
  const summary = {
    msPerPass: { A: meanOf('A'), B: meanOf('B'), C: meanOf('C') },
    AminusB: { mean: (diffs('A', 'B')[0] + diffs('A', 'B')[1]) / 2, perRepeat: diffs('A', 'B') },
    BminusC: { mean: (diffs('B', 'C')[0] + diffs('B', 'C')[1]) / 2, perRepeat: diffs('B', 'C') },
  };
  say(`summary: ${JSON.stringify(summary)}`);

  const result = {
    schema: 'node-sql-parser-t28-abc-variants/v1',
    manifestIdentitySha256: manifest.identitySha256,
    controlSha256: controlSha,
    bundleSha256: bundleShas,
    calls: freeze.hits.length,
    protocol: {
      timing: 'tryFast(sql.trim(), { includeLocations: false }) over frozen hits, original order, duplicates kept',
      warmupPasses: WARMUP_PASSES,
      samples: SAMPLES,
      minSampleMs: MIN_SAMPLE_MS,
      orders: ['A,B,C', 'C,B,A'],
      unit: 'ms per original pass',
      estimateNote: 'B and C replay objects recorded in a separate process, so GC and cache locality differ from A. These are estimates. C still pays for the token copy and the stream constructor.',
    },
    verify,
    runs,
    summary,
  };
  writeFileSync(RESULT_PATH, `${JSON.stringify(result, null, 2)}\n`);
  writeFileSync(LOG_PATH, `${log.join('\n')}\n`);
}

if (process.argv.includes('--worker')) {
  const mode = process.argv[process.argv.indexOf('--worker') + 1];
  if (mode === 'verify') await verifyWorker();
  else if (mode === 'time') {
    const at = process.argv.indexOf('--variant');
    const variant = process.argv[at + 1];
    if (at === -1 || (variant !== 'A' && variant !== 'B' && variant !== 'C')) throw new Error('time worker needs --variant A|B|C');
    await timeWorker(variant);
  } else throw new Error(`unknown worker mode ${mode}`);
} else {
  await driverMain();
}

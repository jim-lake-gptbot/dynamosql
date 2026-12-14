import { createHash } from 'node:crypto';
import { PerformanceObserver } from 'node:perf_hooks';

import { createIndexEncoder, type IndexSpec } from '../src/index';

type Kind = 'HASH' | 'BTREE';
type IntCol = { kind: 'int'; nullable: boolean; nullProb: number };
type StrCol = {
  kind: 'str';
  length: number;
  nullable: boolean;
  nullProb: number;
};
type BinCol = {
  kind: 'bin';
  length: number;
  nullable: boolean;
  nullProb: number;
};
type Col = IntCol | StrCol | BinCol;
type Encode = (
  values: readonly unknown[],
  a: unknown,
  b: number,
  c?: unknown
) => readonly [unknown, unknown];

const POOL = 4096;
const WARM_KEYS = 20000;
const RUN_KEYS = 100000;
const RUNS = 3;
const LONG_KEYS = 300000;
const BYTES_KEYS = 20000;
const BLOB_BYTES = 1500000;
const BLOB_WIDTH = 2000000;

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

function toSpec(kind: Kind, cols: readonly Col[]): IndexSpec {
  const columns = cols.map((c) => {
    if (c.kind === 'int') {
      return { mysqlType: 'INT', nullable: c.nullable };
    }
    if (c.kind === 'str') {
      return {
        mysqlType: 'VARCHAR',
        collation: 'ascii_bin',
        length: c.length,
        nullable: c.nullable,
      };
    }
    return { mysqlType: 'VARBINARY', length: c.length, nullable: c.nullable };
  });
  return (kind === 'HASH'
    ? { indexType: kind, unique: true, columns }
    : { indexType: kind, columns }) as unknown as IndexSpec;
}

function makeValue(c: Col, rng: () => number): unknown {
  if (c.nullable && rng() < c.nullProb) {
    return null;
  }
  if (c.kind === 'int') {
    return Math.floor(rng() * 2 ** 32) - 2 ** 31;
  }
  const n = Math.floor(rng() * (c.length + 1));
  if (c.kind === 'str') {
    let s = '';
    for (let k = 0; k < n; k++) {
      s += String.fromCharCode(33 + Math.floor(rng() * 94));
    }
    return s;
  }
  const b = Buffer.alloc(n);
  for (let k = 0; k < n; k++) {
    b[k] = Math.floor(rng() * 256);
  }
  return b;
}

interface Row {
  values: unknown[];
  pk: number;
}

function makePool(cols: readonly Col[], rng: () => number): Row[] {
  return Array.from({ length: POOL }, () => ({
    values: cols.map((c) => makeValue(c, rng)),
    pk: Math.floor(rng() * 2 ** 31),
  }));
}

function le(n: bigint, width: number): Buffer {
  const out = Buffer.alloc(width);
  let v = n;
  for (let k = 0; k < width; k++) {
    out[k] = Number(v & 0xffn);
    v >>= 8n;
  }
  return out;
}

function be(n: bigint, width: number): Buffer {
  const out = le(n, width);
  return out.reverse();
}

function valueBytes(c: Col, v: unknown, ordered: boolean): Buffer {
  if (c.kind === 'int') {
    const n = BigInt(v as number);
    return ordered ? be(n + 2n ** 31n, 4) : le(BigInt.asUintN(32, n), 4);
  }
  const bytes =
    c.kind === 'str' ? Buffer.from(v as string, 'utf8') : (v as Buffer);
  if (!ordered) {
    const len = Buffer.alloc(4);
    len.writeUInt32LE(bytes.length, 0);
    return Buffer.concat([len, bytes]);
  }
  const out: number[] = [];
  for (const b of bytes) {
    if (b === 0) {
      out.push(0, 0xff);
    } else {
      out.push(b);
    }
  }
  out.push(0, 0);
  return Buffer.from(out);
}

function refBtree(
  cols: readonly Col[],
  values: readonly unknown[],
  txId: number,
  ordinal: number
): Buffer {
  const parts: Buffer[] = [];
  cols.forEach((c, i) => {
    const v = values[i];
    if (c.nullable) {
      if (v === null) {
        parts.push(Buffer.from([0]));
        return;
      }
      parts.push(Buffer.from([1]));
    }
    parts.push(valueBytes(c, v, true));
  });
  const suffix = Buffer.alloc(12);
  suffix.writeBigUInt64BE(BigInt(txId), 0);
  suffix.writeUInt32BE(ordinal, 8);
  parts.push(suffix);
  return Buffer.concat(parts);
}

function hashFrame(c: Col, v: unknown): Buffer {
  if (c.kind === 'int') {
    const b = Buffer.alloc(4);
    b.writeInt32LE(v as number, 0);
    return b;
  }
  const bytes =
    c.kind === 'str' ? Buffer.from(v as string, 'utf8') : (v as Buffer);
  const len = Buffer.alloc(4);
  len.writeUInt32LE(bytes.length, 0);
  return Buffer.concat([len, bytes]);
}

function refHashDigest(
  cols: readonly Col[],
  values: readonly unknown[],
  pk: number
): Buffer {
  const parts: Buffer[] = [];
  let sawNull = false;
  cols.forEach((c, i) => {
    const v = values[i];
    if (v === null) {
      sawNull = true;
      parts.push(Buffer.from([0]));
      return;
    }
    if (c.nullable) {
      parts.push(Buffer.from([1]));
    }
    parts.push(hashFrame(c, v));
  });
  if (sawNull) {
    const pkBuf = Buffer.alloc(8);
    pkBuf.writeDoubleLE(pk === 0 ? 0 : pk, 0);
    parts.push(pkBuf);
  }
  return createHash('sha256').update(Buffer.concat(parts)).digest();
}

function refHash(
  cols: readonly Col[],
  values: readonly unknown[],
  pk: number
): unknown {
  const only = cols[0];
  if (cols.length === 1 && only !== undefined && !only.nullable) {
    const v = values[0];
    if (only.kind === 'int') {
      return Number(v);
    }
    if (only.kind === 'str' && Buffer.byteLength(v as string, 'utf8') < 32) {
      return v;
    }
    if (only.kind === 'bin' && only.length <= 2048) {
      return Buffer.from(v as Buffer);
    }
  }
  return refHashDigest(cols, values, pk);
}

function checksumOf(x: unknown): number {
  if (Buffer.isBuffer(x)) {
    return x.length + (x[0] ?? 0) + (x[x.length - 1] ?? 0);
  }
  if (typeof x === 'string') {
    return x.length + (x.charCodeAt(0) || 0);
  }
  if (typeof x === 'number') {
    return Number.isFinite(x) ? Math.trunc(x * 1000) | 0 : 0;
  }
  if (typeof x === 'bigint') {
    return Number(BigInt.asIntN(32, x));
  }
  return 0;
}

function timeKeys(
  fn: (i: number) => unknown,
  start: number,
  n: number
): { nsPerKey: number; checksum: number } {
  let acc = 0;
  const t0 = process.hrtime.bigint();
  for (let i = start; i < start + n; i++) {
    acc = (acc + checksumOf(fn(i))) | 0;
  }
  const t1 = process.hrtime.bigint();
  return { nsPerKey: Number(t1 - t0) / n, checksum: acc };
}

function median(xs: readonly number[]): number {
  const sorted = [...xs].sort((a, b) => a - b);
  return sorted[Math.floor(sorted.length / 2)] ?? 0;
}

let gcCount = 0;
let gcMs = 0;
const observer = new PerformanceObserver((list) => {
  for (const entry of list.getEntries()) {
    gcCount++;
    gcMs += entry.duration;
  }
});
observer.observe({ entryTypes: ['gc'] });

function resetGc(): void {
  gcCount = 0;
  gcMs = 0;
}

function settle(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 25));
}

function forceGc(): void {
  const g = (globalThis as { gc?: () => void }).gc;
  if (typeof g === 'function') {
    g();
  }
}

function mb(n: number): number {
  return Math.round((n / 1024 / 1024) * 10) / 10;
}

interface Workload {
  name: string;
  ours: (i: number) => unknown;
  ref: (i: number) => unknown;
}

function generic(
  name: string,
  kind: Kind,
  cols: readonly Col[],
  seed: number
): Workload {
  const rng = lcg(seed);
  const pool = makePool(cols, rng);
  const spec = toSpec(kind, cols);
  const enc = createIndexEncoder(spec) as unknown as Encode;
  const ours = (i: number): unknown => {
    const row = pool[i % POOL] as Row;
    return kind === 'BTREE'
      ? enc(row.values, i + 1, i & 0xffff)[1]
      : enc(row.values, 0, 0, row.pk)[0];
  };
  const ref = (i: number): unknown => {
    const row = pool[i % POOL] as Row;
    return kind === 'BTREE'
      ? refBtree(cols, row.values, i + 1, i & 0xffff)
      : refHash(cols, row.values, row.pk);
  };
  return { name, ours, ref };
}

function blobWorkload(seed: number): Workload {
  const rng = lcg(seed);
  const blobCols: Col[] = [
    { kind: 'bin', length: BLOB_WIDTH, nullable: false, nullProb: 0 },
  ];
  const smallCols: Col[] = [{ kind: 'int', nullable: false, nullProb: 0 }];
  const blobs = Array.from({ length: 8 }, () => {
    const b = Buffer.alloc(BLOB_BYTES);
    for (let k = 0; k < b.length; k++) {
      b[k] = Math.floor(rng() * 256);
    }
    return b;
  });
  const smalls = makePool(smallCols, rng);
  const blobEnc = createIndexEncoder(
    toSpec('HASH', blobCols)
  ) as unknown as Encode;
  const smallEnc = createIndexEncoder(
    toSpec('HASH', smallCols)
  ) as unknown as Encode;
  const ours = (i: number): unknown => {
    if (i % 1000 === 0) {
      return blobEnc([blobs[Math.floor(i / 1000) % blobs.length]], 0, 0, 0)[0];
    }
    const row = smalls[i % POOL] as Row;
    return smallEnc(row.values, 0, 0, row.pk)[0];
  };
  const ref = (i: number): unknown => {
    if (i % 1000 === 0) {
      return refHash(blobCols, [blobs[Math.floor(i / 1000) % blobs.length]], 0);
    }
    const row = smalls[i % POOL] as Row;
    return refHash(smallCols, row.values, row.pk);
  };
  return { name: 'HASH 2000000-byte BLOB, then INT keys', ours, ref };
}

function buildWorkloads(): Workload[] {
  const int0: IntCol = { kind: 'int', nullable: false, nullProb: 0 };
  const intNullNoNull: IntCol = { kind: 'int', nullable: true, nullProb: 0 };
  const intNullable: IntCol = { kind: 'int', nullable: true, nullProb: 0.3 };
  const str20: StrCol = {
    kind: 'str',
    length: 20,
    nullable: false,
    nullProb: 0,
  };
  const str32: StrCol = {
    kind: 'str',
    length: 32,
    nullable: false,
    nullProb: 0,
  };
  const bin64: BinCol = {
    kind: 'bin',
    length: 64,
    nullable: false,
    nullProb: 0,
  };
  const mixed: Col[] = [
    { kind: 'int', nullable: true, nullProb: 0.2 },
    { kind: 'str', length: 40, nullable: true, nullProb: 0.2 },
    { kind: 'bin', length: 16, nullable: true, nullProb: 0.2 },
  ];
  return [
    generic('HASH direct INT', 'HASH', [int0], 11),
    generic('HASH short string (20)', 'HASH', [str20], 12),
    generic('HASH direct binary (64)', 'HASH', [bin64], 13),
    generic('BTREE single INT', 'BTREE', [int0], 14),
    generic('BTREE single string (32)', 'BTREE', [str32], 15),
    generic('HASH nullable INT, no NULL', 'HASH', [intNullNoNull], 16),
    generic('HASH nullable INT, with NULL', 'HASH', [intNullable], 17),
    generic('HASH mixed composite', 'HASH', mixed, 18),
    generic('BTREE mixed composite', 'BTREE', mixed, 19),
    blobWorkload(20),
  ];
}

function sameEncoding(a: unknown, b: unknown): boolean {
  if (Buffer.isBuffer(a) && Buffer.isBuffer(b)) {
    return a.equals(b);
  }
  return Object.is(a, b);
}

function bytesAgree(w: Workload, count: number): number {
  for (let i = 0; i < count; i++) {
    const a = w.ours(i);
    const b = w.ref(i);
    if (!sameEncoding(a, b)) {
      throw new Error(`byte mismatch for ${w.name} at key ${String(i)}`);
    }
  }
  return count;
}

function closureReport(name: string, fn: unknown): string {
  const src = Function.prototype.toString.call(fn);
  const dispatch = /switch\s*\(|\.kind\b|typeof .*kind/.test(src);
  return `${name}: ${String(src.length)} chars, per-call schema dispatch in outer closure: ${String(dispatch)}`;
}

function orderAgrees(w: Workload): boolean {
  const sample = 2000;
  for (let i = 0; i + 1 < sample; i++) {
    const a = w.ours(i) as Buffer;
    const b = w.ours(i + 1) as Buffer;
    const ra = w.ref(i) as Buffer;
    const rb = w.ref(i + 1) as Buffer;
    if (Math.sign(Buffer.compare(a, b)) !== Math.sign(Buffer.compare(ra, rb))) {
      return false;
    }
  }
  return true;
}

async function main(): Promise<void> {
  const forced = typeof (globalThis as { gc?: unknown }).gc === 'function';
  const timingRows: Record<string, string | number>[] = [];
  const memoryRows: Record<string, string | number>[] = [];

  const bytesRows: Record<string, string | number>[] = [];
  for (const w of buildWorkloads()) {
    if (w.name.startsWith('BTREE') && !orderAgrees(w)) {
      throw new Error(`order mismatch for ${w.name}`);
    }
    if (w.name.startsWith('HASH')) {
      bytesRows.push({
        workload: w.name,
        'keys compared': bytesAgree(w, BYTES_KEYS),
        result: 'identical',
      });
    }
    timeKeys(w.ours, 0, WARM_KEYS);
    timeKeys(w.ref, 0, WARM_KEYS);
    forceGc();
    const warm = process.memoryUsage();

    resetGc();
    const oursRuns: number[] = [];
    let oursChecksum = 0;
    for (let r = 0; r < RUNS; r++) {
      const t = timeKeys(w.ours, r * RUN_KEYS, RUN_KEYS);
      oursRuns.push(t.nsPerKey);
      if (r === 0) {
        oursChecksum = t.checksum;
      }
    }
    await settle();
    const oursGc = { count: gcCount, ms: gcMs };

    resetGc();
    const refRuns: number[] = [];
    for (let r = 0; r < RUNS; r++) {
      refRuns.push(timeKeys(w.ref, r * RUN_KEYS, RUN_KEYS).nsPerKey);
    }
    await settle();
    const refGc = { count: gcCount, ms: gcMs };

    resetGc();
    timeKeys(w.ours, 0, LONG_KEYS);
    await settle();
    const longGc = { count: gcCount, ms: gcMs };
    forceGc();
    const long = process.memoryUsage();

    const oursNs = median(oursRuns);
    const refNs = median(refRuns);
    timingRows.push({
      workload: w.name,
      'ours ns/key': Math.round(oursNs),
      'ref ns/key': Math.round(refNs),
      'ref/ours': Math.round((refNs / oursNs) * 100) / 100,
      'ours GC': oursGc.count,
      'ours GC ms': Math.round(oursGc.ms * 10) / 10,
      'ref GC': refGc.count,
      'ref GC ms': Math.round(refGc.ms * 10) / 10,
      'long-run GC': longGc.count,
      checksum: oursChecksum,
    });
    memoryRows.push({
      workload: w.name,
      'heapUsed warm MB': mb(warm.heapUsed),
      'heapUsed long MB': mb(long.heapUsed),
      'external warm MB': mb(warm.external),
      'external long MB': mb(long.external),
      'arrayBuffers warm MB': mb(warm.arrayBuffers),
      'arrayBuffers long MB': mb(long.arrayBuffers),
    });
  }

  observer.disconnect();
  console.log(`node ${process.version} (${process.platform} ${process.arch})`);
  console.log(
    'HASH byte equality, encoder vs spec reference (mismatches throw before timing):'
  );
  console.table(bytesRows);
  const closureSample = generic(
    'closure sample',
    'HASH',
    [{ kind: 'str', length: 20, nullable: true, nullProb: 0.2 }],
    21
  );
  console.log(
    closureReport('HASH nullable string closure', closureSample.ours)
  );
  const inner = createIndexEncoder(
    toSpec('HASH', [{ kind: 'int', nullable: true, nullProb: 0 }])
  );
  console.log(closureReport('HASH nullable INT closure', inner));
  console.log(`forced gc available: ${String(forced)}`);
  console.log(
    `runs: ${String(RUNS)} x ${String(RUN_KEYS)} keys, warm-up ${String(WARM_KEYS)}, long run ${String(LONG_KEYS)} keys`
  );
  console.log(
    'ns/key is the median of the runs. GC counts come from perf_hooks gc entries.'
  );
  console.table(timingRows);
  console.log(
    'Memory after warm-up and after the long run (MB, process.memoryUsage()).'
  );
  console.table(memoryRows);
}

await main();

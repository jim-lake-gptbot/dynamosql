import { createHash, hash as oneShotHash, type Hash } from 'node:crypto';
import { selectCanonicalString } from './canonical_string';
import { indexTxId } from './index_tx_id';
import type { ColumnPlan, IndexPlan } from './index_plan';

type Encode = (sink: Sink, value: unknown) => void;
type Feeder = (sink: Sink, value: unknown) => boolean;
type Read = (value: unknown) => number | bigint | string | Buffer;
type Encoded = number | bigint | string | Buffer;
type KeyEncoder = (
  values: readonly unknown[],
  encodedPrimaryKey: unknown
) => Encoded;
type UniqueEncoder = (
  values: readonly unknown[],
  txId: number | bigint,
  changeOrdinal: number,
  encodedPrimaryKey?: unknown
) => [Encoded, number | bigint];
type NonUniqueEncoder = (
  values: readonly unknown[],
  txId: number | bigint,
  changeOrdinal: number,
  encodedPrimaryKey?: unknown
) => [Encoded, Buffer];

interface Sink {
  readonly buf: Buffer;
  len: number;
  hash: Hash | undefined;
}

const LOW_BYTES_DIVISOR = 2 ** 48;
const WORKSPACE_BYTES = 1024;

const NULL_MARKER = 0;
const PRESENT_MARKER = 1;

export function createHashEncoder(
  plan: IndexPlan
): UniqueEncoder | NonUniqueEncoder {
  if (plan.indexType !== 'HASH') {
    throw new TypeError('createHashEncoder requires a HASH plan');
  }
  const key = hashKeyEncoder(plan);
  if (plan.unique) {
    return (values, txId, _changeOrdinal, encodedPrimaryKey) => [
      key(values, encodedPrimaryKey),
      txId,
    ];
  }
  return (values, txId, changeOrdinal, encodedPrimaryKey) => [
    key(values, encodedPrimaryKey),
    indexTxId(txId, changeOrdinal),
  ];
}

function hashKeyEncoder(plan: IndexPlan): KeyEncoder {
  const [only] = plan.columns;
  if (plan.hashKind === 'digest' || only === undefined) {
    return digestEncoder(plan);
  }
  const read = directRead(only);
  return (values) => read(values[0]);
}

function digestEncoder(plan: IndexPlan): KeyEncoder {
  const feeders = plan.columns.map((column) => feederFor(column));
  const count = feeders.length;
  const sink: Sink = {
    buf: Buffer.allocUnsafe(WORKSPACE_BYTES),
    len: 0,
    hash: undefined,
  };
  return (values, encodedPrimaryKey) => {
    sink.len = 0;
    sink.hash = undefined;
    let sawNull = false;
    for (let i = 0; i < count; i++) {
      const feeder = feeders[i] as Feeder;
      if (feeder(sink, values[i])) {
        sawNull = true;
      }
    }
    if (sawNull) {
      feedPrimaryKey(sink, encodedPrimaryKey);
    }
    return finish(sink);
  };
}

function finish(sink: Sink): Buffer {
  const pending = sink.buf.subarray(0, sink.len);
  const streamed = sink.hash;
  sink.hash = undefined;
  sink.len = 0;
  if (streamed === undefined) {
    return oneShotHash('sha256', pending, 'buffer');
  }
  streamed.update(pending);
  return streamed.digest();
}

function spill(sink: Sink): Hash {
  const hash = sink.hash ?? createHash('sha256');
  sink.hash = hash;
  if (sink.len > 0) {
    hash.update(sink.buf.subarray(0, sink.len));
    sink.len = 0;
  }
  return hash;
}

function fixed(sink: Sink, width: number): number {
  if (sink.len + width > sink.buf.length) {
    spill(sink);
  }
  const at = sink.len;
  sink.len += width;
  return at;
}

function appendBytes(sink: Sink, bytes: Uint8Array): void {
  if (sink.len + bytes.length <= sink.buf.length) {
    sink.buf.set(bytes, sink.len);
    sink.len += bytes.length;
  } else {
    spill(sink).update(bytes);
  }
}

function appendText(sink: Sink, text: string, byteLength: number): void {
  if (sink.len + byteLength <= sink.buf.length) {
    sink.buf.write(text, sink.len, byteLength, 'utf8');
    sink.len += byteLength;
  } else {
    spill(sink).update(text, 'utf8');
  }
}

function feedPrimaryKey(sink: Sink, key: unknown): void {
  if (Buffer.isBuffer(key)) {
    appendBytes(sink, key);
  } else if (typeof key === 'string') {
    appendText(sink, key, Buffer.byteLength(key, 'utf8'));
  } else if (typeof key === 'bigint') {
    sink.buf.writeBigUInt64LE(BigInt.asUintN(64, key), fixed(sink, 8));
  } else {
    const n = key as number;
    sink.buf.writeDoubleLE(n === 0 ? 0 : n, fixed(sink, 8));
  }
}

function feederFor(column: ColumnPlan): Feeder {
  const encode = encodeFor(column);
  if (!column.nullable) {
    return (sink, value) => {
      encode(sink, value);
      return false;
    };
  }
  return (sink, value) => {
    if (value === null) {
      sink.buf[fixed(sink, 1)] = NULL_MARKER;
      return true;
    }
    sink.buf[fixed(sink, 1)] = PRESENT_MARKER;
    encode(sink, value);
    return false;
  };
}

function encodeFor(column: ColumnPlan): Encode {
  switch (column.kind) {
    case 'int':
      return intEncode(column);
    case 'bit':
      return bitEncode(column);
    case 'float':
      return (sink, value) => {
        const f = Math.fround(value as number);
        sink.buf.writeFloatLE(f === 0 ? 0 : f, fixed(sink, 4));
      };
    case 'double':
    case 'decimalSmall':
      return (sink, value) => {
        const n = value as number;
        sink.buf.writeDoubleLE(n === 0 ? 0 : n, fixed(sink, 8));
      };
    case 'decimalWide': {
      const width = column.hashWidth;
      return (sink, value) => {
        writeWide(sink.buf, fixed(sink, width), value as bigint, width);
      };
    }
    case 'date':
      return (sink, value) => {
        sink.buf.writeInt32LE(value as number, fixed(sink, 4));
      };
    case 'datetime':
      return (sink, value) => {
        sink.buf.writeBigInt64LE(value as bigint, fixed(sink, 8));
      };
    case 'timestamp':
      return (sink, value) => {
        sink.buf.writeBigInt64LE(value as bigint, fixed(sink, 8));
      };
    case 'time':
      return (sink, value) => {
        sink.buf.writeBigInt64LE(BigInt(value as number), fixed(sink, 8));
      };
    case 'year':
      return (sink, value) => {
        sink.buf.writeInt32LE(value as number, fixed(sink, 4));
      };
    case 'char': {
      const canonical = canonicalFor(column);
      return (sink, value) => {
        const text = canonical(value as string);
        const byteLength = Buffer.byteLength(text, 'utf8');
        sink.buf.writeUInt32LE(byteLength, fixed(sink, 4));
        appendText(sink, text, byteLength);
      };
    }
    case 'binary':
      return (sink, value) => {
        const bytes = value as Uint8Array;
        sink.buf.writeUInt32LE(bytes.length, fixed(sink, 4));
        appendBytes(sink, bytes);
      };
  }
}

function intEncode(column: ColumnPlan): Encode {
  const width = column.width;
  if (column.isBigint) {
    if (column.signed) {
      return (sink, value) => {
        sink.buf.writeBigInt64LE(value as bigint, fixed(sink, 8));
      };
    }
    return (sink, value) => {
      sink.buf.writeBigUInt64LE(value as bigint, fixed(sink, 8));
    };
  }
  if (column.signed) {
    return (sink, value) => {
      sink.buf.writeIntLE(value as number, fixed(sink, width), width);
    };
  }
  return (sink, value) => {
    sink.buf.writeUIntLE(value as number, fixed(sink, width), width);
  };
}

function bitEncode(column: ColumnPlan): Encode {
  const width = column.width;
  if (column.isBigint) {
    const unused = 8 - width;
    return (sink, value) => {
      sink.buf.writeBigUInt64LE(value as bigint, fixed(sink, 8));
      sink.len -= unused;
    };
  }
  if (width <= 6) {
    return (sink, value) => {
      sink.buf.writeUIntLE(value as number, fixed(sink, width), width);
    };
  }
  return (sink, value) => {
    const n = value as number;
    const at = fixed(sink, 7);
    sink.buf.writeUIntLE(n % LOW_BYTES_DIVISOR, at, 6);
    sink.buf[at + 6] = Math.floor(n / LOW_BYTES_DIVISOR);
  };
}

function directRead(column: ColumnPlan): Read {
  switch (column.kind) {
    case 'int':
    case 'bit':
      return (value) => value as number | bigint;
    case 'float':
      return (value) => {
        const f = Math.fround(value as number);
        return f === 0 ? 0 : f;
      };
    case 'double':
    case 'decimalSmall':
      return (value) => {
        const n = value as number;
        return n === 0 ? 0 : n;
      };
    case 'decimalWide': {
      const width = column.hashWidth;
      return (value) => {
        const out = Buffer.alloc(width);
        writeWide(out, 0, value as bigint, width);
        return out;
      };
    }
    case 'char': {
      const canonical = canonicalFor(column);
      return (value) => canonical(value as string);
    }
    case 'binary':
      return (value) => Buffer.from(value as Uint8Array);
    default:
      throw new Error('column has no direct key representation');
  }
}

function canonicalFor(column: ColumnPlan): (value: string) => string {
  if (column.collation === undefined) {
    throw new Error('column has no collation');
  }
  return selectCanonicalString(column.collation);
}

function writeWide(target: Buffer, at: number, n: bigint, width: number): void {
  let rest = BigInt.asUintN(8 * width, n);
  for (let i = 0; i < width; i++) {
    target[at + i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
}

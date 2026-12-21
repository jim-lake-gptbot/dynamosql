import {
  MAX_BTREE_TUPLE_BYTES,
  type ColumnPlan,
  type IndexPlan,
} from './index_plan';
import { writeIndexTxId } from './index_tx_id';
import { selectWeightString } from './weight_string';

export type Writer = (buf: Buffer, at: number, value: unknown) => number;

const DAY_MICROS = 86400000000n;
const MARKER = 1;
const TWO_POW_48 = 2 ** 48;
const SIGN_BIT = 0x80000000;

const scratch = new DataView(new ArrayBuffer(8));

export function createBtreeEncoder(
  plan: IndexPlan
): (
  values: readonly unknown[],
  txId: number | bigint,
  changeOrdinal: number
) => readonly ['ALL', Buffer] {
  if (plan.indexType !== 'BTREE') {
    throw new TypeError('Index plan is not a BTREE index');
  }
  if (plan.tupleBytes > MAX_BTREE_TUPLE_BYTES) {
    throw new RangeError(
      `BTREE tuple exceeds ${String(MAX_BTREE_TUPLE_BYTES)} bytes`
    );
  }
  const arity = plan.columns.length;
  const maxBytes = plan.maxBytes;
  const writers = createBtreeWriters(plan);

  if (plan.columns.every(isDirect)) {
    if (arity === 1) {
      const write = writers[0] as Writer;
      return (values, txId, changeOrdinal) => {
        const out = Buffer.allocUnsafe(maxBytes);
        writeIndexTxId(out, write(out, 0, values[0]), txId, changeOrdinal);
        return ['ALL', out];
      };
    }
    return (values, txId, changeOrdinal) => {
      const out = Buffer.allocUnsafe(maxBytes);
      let at = 0;
      for (let i = 0; i < arity; i++) {
        at = (writers[i] as Writer)(out, at, values[i]);
      }
      writeIndexTxId(out, at, txId, changeOrdinal);
      return ['ALL', out];
    };
  }

  const workspace = Buffer.allocUnsafe(maxBytes);
  return (values, txId, changeOrdinal) => {
    let at = 0;
    for (let i = 0; i < arity; i++) {
      at = (writers[i] as Writer)(workspace, at, values[i]);
    }
    at = writeIndexTxId(workspace, at, txId, changeOrdinal);
    const out = Buffer.allocUnsafe(at);
    workspace.copy(out, 0, 0, at);
    return ['ALL', out];
  };
}

export function createBtreeWriters(plan: IndexPlan): readonly Writer[] {
  return plan.columns.map((column, position) => makeWriter(column, position));
}

function isDirect(column: ColumnPlan): boolean {
  return !column.nullable && column.kind !== 'char' && column.kind !== 'binary';
}

function makeWriter(column: ColumnPlan, position: number): Writer {
  switch (column.kind) {
    case 'int':
      return intWriter(column);
    case 'bit':
      return bitWriter(column);
    case 'decimalSmall':
      return guard(column, (buf, at, value) => {
        const v = value as number;
        buf[at] = MARKER;
        writeOrderedDouble(buf, at + 1, v === 0 ? 0 : v);
        return at + 1 + 8;
      });
    case 'decimalWide': {
      const bias = column.btreeBias;
      const width = column.btreeWidth;
      return guard(column, (buf, at, value) => {
        const v = (value as bigint) + bias;
        buf[at] = MARKER;
        writeBigBE(buf, at + 1, width, v);
        return at + 1 + width;
      });
    }
    case 'float':
      return guard(column, (buf, at, value) => {
        const v = value as number;
        scratch.setFloat32(0, v === 0 ? 0 : v, false);
        let bits = scratch.getUint32(0, false);
        if (bits === SIGN_BIT) bits = 0;
        buf[at] = MARKER;
        writeOrderedBits32(buf, at + 1, bits);
        return at + 1 + 4;
      });
    case 'double':
      return guard(column, (buf, at, value) => {
        const v = value as number;
        buf[at] = MARKER;
        writeOrderedDouble(buf, at + 1, v === 0 ? 0 : v);
        return at + 1 + 8;
      });
    case 'date':
      return guard(column, (buf, at, value) => {
        const days = value as number;
        buf[at] = MARKER;
        buf.writeUInt32BE(civilDateCode(days), at + 1);
        return at + 1 + 4;
      });
    case 'time': {
      const bias = column.btreeBias;
      return guard(column, (buf, at, value) => {
        buf[at] = MARKER;
        buf.writeBigUInt64BE(BigInt(value as number) + bias, at + 1);
        return at + 1 + 8;
      });
    }
    case 'datetime':
      return guard(column, (buf, at, value) => {
        buf[at] = MARKER;
        buf.writeBigUInt64BE(datetimeRank(value as bigint), at + 1);
        return at + 1 + 8;
      });
    case 'timestamp': {
      const bias = column.btreeBias;
      return guard(column, (buf, at, value) => {
        buf[at] = MARKER;
        buf.writeBigUInt64BE((value as bigint) + bias, at + 1);
        return at + 1 + 8;
      });
    }
    case 'year':
      return guard(column, (buf, at, value) => {
        buf[at] = MARKER;
        buf.writeUInt32BE(value as number, at + 1);
        return at + 1 + 4;
      });
    case 'char':
      return charWriter(column, position);
    case 'binary':
      return binaryWriter(column);
  }
}

function guard(column: ColumnPlan, write: Writer): Writer {
  if (!column.nullable) {
    return write;
  }
  return (buf, at, value) => {
    if (value === null) {
      buf[at] = 0;
      return at + 1;
    }
    return write(buf, at, value);
  };
}

function intWriter(column: ColumnPlan): Writer {
  if (column.isBigint) {
    const bias = column.btreeBias;
    return guard(column, (buf, at, value) => {
      const v = (value as bigint) + bias;
      buf[at] = MARKER;
      buf.writeBigUInt64BE(v, at + 1);
      return at + 1 + 8;
    });
  }
  const width = column.width;
  const bias = Number(column.btreeBias);
  return guard(column, (buf, at, value) => {
    const v = (value as number) + bias;
    buf[at] = MARKER;
    buf.writeUIntBE(v, at + 1, width);
    return at + 1 + width;
  });
}

function bitWriter(column: ColumnPlan): Writer {
  const width = column.width;
  if (column.isBigint) {
    return guard(column, (buf, at, value) => {
      buf[at] = MARKER;
      writeBigBE(buf, at + 1, width, value as bigint);
      return at + 1 + width;
    });
  }
  return guard(column, (buf, at, value) => {
    const v = value as number;
    buf[at] = MARKER;
    if (width <= 6) {
      buf.writeUIntBE(v, at + 1, width);
    } else {
      const high = Math.floor(v / TWO_POW_48);
      buf[at + 1] = high;
      buf.writeUIntBE(v - high * TWO_POW_48, at + 2, 6);
    }
    return at + 1 + width;
  });
}

function charWriter(column: ColumnPlan, position: number): Writer {
  if (column.collation === undefined) {
    throw new Error(`column ${String(position)} has no collation`);
  }
  const select = selectWeightString(column.collation);
  return guard(column, (buf, at, value) => {
    const frame = select(value as string);
    buf.set(frame, at);
    return at + frame.length;
  });
}

function binaryWriter(column: ColumnPlan): Writer {
  return guard(column, (buf, at, value) => {
    buf[at] = MARKER;
    let out = at + 1;
    for (const byte of value as Uint8Array) {
      buf[out++] = byte;
      if (byte === 0) buf[out++] = 0xff;
    }
    buf[out++] = 0;
    buf[out++] = 0;
    return out;
  });
}

function datetimeRank(value: bigint): bigint {
  let days = value / DAY_MICROS;
  let micros = value % DAY_MICROS;
  if (micros < 0n) {
    micros += DAY_MICROS;
    days -= 1n;
  }
  return BigInt(civilDateCode(Number(days))) * DAY_MICROS + micros;
}

function civilDateCode(days: number): number {
  const z = days + 719468;
  const era = Math.floor(z / 146097);
  const doe = z - era * 146097;
  const yoe = Math.floor(
    (doe -
      Math.floor(doe / 1460) +
      Math.floor(doe / 36524) -
      Math.floor(doe / 146096)) /
      365
  );
  const doy = doe - (365 * yoe + Math.floor(yoe / 4) - Math.floor(yoe / 100));
  const mp = Math.floor((5 * doy + 2) / 153);
  const day = doy - Math.floor((153 * mp + 2) / 5) + 1;
  const month = mp < 10 ? mp + 3 : mp - 9;
  const year = yoe + era * 400 + (month <= 2 ? 1 : 0);
  return year * 10000 + month * 100 + day;
}

function writeBigBE(
  buf: Buffer,
  at: number,
  width: number,
  value: bigint
): void {
  let rest = value;
  for (let i = width - 1; i >= 0; i--) {
    buf[at + i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
}

function writeOrderedBits32(buf: Buffer, at: number, bits: number): void {
  if ((bits & SIGN_BIT) !== 0) {
    buf.writeUInt32BE(~bits >>> 0, at);
  } else {
    buf.writeUInt32BE((bits | SIGN_BIT) >>> 0, at);
  }
}

function writeOrderedDouble(buf: Buffer, at: number, value: number): void {
  scratch.setFloat64(0, value, false);
  const hi = scratch.getUint32(0, false);
  const lo = scratch.getUint32(4, false);
  if ((hi & SIGN_BIT) !== 0) {
    buf.writeUInt32BE(~hi >>> 0, at);
    buf.writeUInt32BE(~lo >>> 0, at + 4);
  } else {
    buf.writeUInt32BE((hi | SIGN_BIT) >>> 0, at);
    buf.writeUInt32BE(lo, at + 4);
  }
}

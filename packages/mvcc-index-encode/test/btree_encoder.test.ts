import { expect } from 'chai';
import { describe, it } from 'mocha';

import { createBtreeEncoder } from '../src/btree_encoder';
import type { IndexSpec } from '../src/index';
import { planIndex, type IndexPlan } from '../src/index_plan';
import { expectAscending } from './order';

type Encoder = (
  values: readonly unknown[],
  txId: number | bigint,
  changeOrdinal: number
) => Buffer;
type ColumnSpec = IndexSpec['columns'][number];
type Chain = [string, Uint8Array][];

interface Built {
  readonly plan: IndexPlan;
  readonly encode: Encoder;
}

const build = (...columns: IndexSpec['columns']): Built => {
  const plan = planIndex({ indexType: 'BTREE', columns });
  const encoder = createBtreeEncoder(plan);
  return {
    plan,
    encode: (values, txId, changeOrdinal) =>
      encoder(values, txId, changeOrdinal)[1],
  };
};

const btreeOf = (...columns: IndexSpec['columns']): Encoder =>
  build(...columns).encode;

const single = (column: ColumnSpec): Encoder => btreeOf(column);

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString('hex');
}

function label(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (value instanceof Uint8Array) return `0x${hex(value)}`;
  if (typeof value === 'string' || typeof value === 'number')
    return String(value);
  return typeof value;
}

function ordered(
  encode: Encoder,
  tuples: readonly (readonly unknown[])[],
  relation: '<' | '=' = '<'
): void {
  const chain: Chain = tuples.map((tuple) => [
    tuple.map(label).join(','),
    encode(tuple, 0, 0),
  ]);
  expectAscending(chain, relation);
}

function utcMicros(
  y: number,
  mo: number,
  d: number,
  h = 0,
  mi = 0,
  s = 0,
  us = 0
): bigint {
  return BigInt(Date.UTC(y, mo - 1, d, h, mi, s)) * 1000n + BigInt(us);
}

function epochDay(y: number, mo: number, d: number): number {
  return Date.UTC(y, mo - 1, d) / 86400000;
}

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const U64_MAX = 2n ** 64n - 1n;

function rng(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function randomBits(next: () => number, bytes: number): bigint {
  let out = 0n;
  for (let i = 0; i < bytes; i++) {
    out = (out << 8n) | BigInt(Math.floor(next() * 256));
  }
  return out;
}

function hexOfBig(value: bigint, bytes: number): string {
  return value.toString(16).padStart(bytes * 2, '0');
}

function referenceSuffix(txId: bigint, ordinal: number): string {
  return hexOfBig(txId, 8) + hexOfBig(BigInt(ordinal), 4);
}

function referenceDouble(value: number): string {
  const view = new DataView(new ArrayBuffer(8));
  view.setFloat64(0, value === 0 ? 0 : value);
  const bits = view.getBigUint64(0);
  const mask = U64_MAX;
  const ordered =
    (bits & (1n << 63n)) !== 0n ? bits ^ mask : bits | (1n << 63n);
  return hexOfBig(ordered, 8);
}

describe('BTREE encoder ordering', () => {
  it('orders signed integer endpoints for every width', () => {
    ordered(single({ mysqlType: 'TINYINT' }), [[-128], [-1], [0], [127]]);
    ordered(single({ mysqlType: 'SMALLINT' }), [[-32768], [-1], [0], [32767]]);
    ordered(single({ mysqlType: 'MEDIUMINT' }), [
      [-8388608],
      [-1],
      [0],
      [8388607],
    ]);
    ordered(single({ mysqlType: 'INT' }), [
      [-2147483648],
      [-1],
      [0],
      [2147483647],
    ]);
    ordered(single({ mysqlType: 'BIGINT' }), [
      [INT64_MIN],
      [-1n],
      [0n],
      [INT64_MAX],
    ]);
  });

  it('orders unsigned integer endpoints for every width', () => {
    ordered(single({ mysqlType: 'TINYINT', unsigned: true }), [
      [0],
      [1],
      [255],
    ]);
    ordered(single({ mysqlType: 'SMALLINT', unsigned: true }), [
      [0],
      [1],
      [65535],
    ]);
    ordered(single({ mysqlType: 'MEDIUMINT', unsigned: true }), [
      [0],
      [1],
      [16777215],
    ]);
    ordered(single({ mysqlType: 'INT', unsigned: true }), [
      [0],
      [1],
      [4294967295],
    ]);
    ordered(single({ mysqlType: 'BIGINT', unsigned: true }), [
      [0n],
      [1n],
      [U64_MAX],
    ]);
    ordered(single({ mysqlType: 'SERIAL' }), [[0n], [1n], [U64_MAX]]);
  });

  it('orders BOOL values -1, 0, 1 and 2 as distinct ascending keys', () => {
    ordered(single({ mysqlType: 'BOOL' }), [[-1], [0], [1], [2]]);
    ordered(single({ mysqlType: 'BOOLEAN' }), [[-1], [0], [1], [2]]);
  });

  it('orders BIT widths on both sides of the number and bigint paths', () => {
    ordered(single({ mysqlType: 'BIT', length: 9 }), [
      [0],
      [255],
      [256],
      [511],
    ]);
    ordered(single({ mysqlType: 'BIT', length: 53 }), [
      [0],
      [1],
      [2 ** 48 - 1],
      [2 ** 48],
      [2 ** 53 - 1],
    ]);
    ordered(single({ mysqlType: 'BIT', length: 54 }), [
      [0n],
      [1n],
      [2n ** 53n],
      [2n ** 54n - 1n],
    ]);
    ordered(single({ mysqlType: 'BIT', length: 57 }), [
      [0n],
      [2n ** 56n],
      [2n ** 57n - 1n],
    ]);
    ordered(single({ mysqlType: 'BIT', length: 64 }), [
      [0n],
      [2n ** 63n],
      [U64_MAX],
    ]);
  });

  it('orders small DECIMAL values, including signed zero and adjacent magnitudes', () => {
    ordered(single({ mysqlType: 'DECIMAL', precision: 15, scale: 2 }), [
      [-9999999999999.99],
      [-1.5],
      [-0.01],
      [0],
      [0.01],
      [0.1],
      [1.5],
      [9999999999999.99],
    ]);
    ordered(single({ mysqlType: 'DECIMAL', precision: 15, scale: 0 }), [
      [-999999999999999],
      [-999999999999998],
      [999999999999998],
      [999999999999999],
    ]);
    ordered(
      single({ mysqlType: 'DECIMAL', precision: 15, scale: 2 }),
      [[-0], [0]],
      '='
    );
  });

  it('orders wide DECIMAL coefficients at precisions 16, 38, 39 and 65', () => {
    for (const precision of [16, 38, 39, 65]) {
      const digits = 10n ** BigInt(precision) - 1n;
      ordered(single({ mysqlType: 'DECIMAL', precision, scale: 0 }), [
        [-digits],
        [-digits + 1n],
        [-1n],
        [0n],
        [1n],
        [digits - 1n],
        [digits],
      ]);
    }
    ordered(single({ mysqlType: 'DECIMAL', precision: 16, scale: 2 }), [
      [149n],
      [150n],
      [151n],
    ]);
  });

  it('orders negative floats and treats both zeros as equal', () => {
    ordered(single({ mysqlType: 'FLOAT' }), [
      [-1e30],
      [-1.5],
      [-1e-30],
      [0],
      [1e-30],
      [1.5],
      [1e30],
    ]);
    ordered(single({ mysqlType: 'FLOAT' }), [[-1e-50], [0]], '=');
    ordered(single({ mysqlType: 'FLOAT' }), [[-0], [0]], '=');
    ordered(single({ mysqlType: 'DOUBLE' }), [
      [-Number.MAX_VALUE],
      [-1.5],
      [-Number.MIN_VALUE],
      [0],
      [Number.MIN_VALUE],
      [1.5],
      [Number.MAX_VALUE],
    ]);
    ordered(single({ mysqlType: 'DOUBLE' }), [[-0], [0]], '=');
  });

  it('orders DATETIME(6) microseconds near year 9999 and around the epoch', () => {
    const last = utcMicros(9999, 12, 31, 23, 59, 59);
    ordered(single({ mysqlType: 'DATETIME' }), [
      [last + 999998n],
      [last + 999999n],
    ]);
    ordered(single({ mysqlType: 'DATETIME' }), [
      [utcMicros(1969, 12, 31, 23, 59, 59, 999999)],
      [0n],
      [1n],
    ]);
    ordered(single({ mysqlType: 'DATETIME' }), [[-1n], [0n]]);
    ordered(single({ mysqlType: 'DATETIME' }), [
      [-1n],
      [utcMicros(1970, 1, 1)],
    ]);
  });

  it('orders DATE across UTC day boundaries', () => {
    ordered(single({ mysqlType: 'DATE' }), [[-1], [0], [1]]);
    ordered(single({ mysqlType: 'DATE' }), [
      [epochDay(2023, 12, 31)],
      [epochDay(2024, 1, 1)],
    ]);
  });

  it('orders TIME endpoints, fractions and durations above int32', () => {
    ordered(single({ mysqlType: 'TIME' }), [
      [-3020399000000],
      [-2147483649],
      [-1500000],
      [-1],
      [0],
      [1],
      [2147483648],
      [3020399000000],
    ]);
  });

  it('orders TIME values at the int32 boundaries', () => {
    const time = single({ mysqlType: 'TIME' });
    expectAscending(
      [
        ['-2^31 microseconds', time([-2147483648], 1, 0)],
        ['-1 microsecond', time([-1], 1, 0)],
        ['0', time([0], 1, 0)],
        ['2^31 microseconds', time([2147483648], 1, 0)],
      ],
      '<'
    );
  });

  it('orders YEAR endpoints', () => {
    ordered(single({ mysqlType: 'YEAR' }), [[1901], [2024], [2155]]);
  });

  it('orders TIMESTAMP endpoints', () => {
    ordered(single({ mysqlType: 'TIMESTAMP' }), [
      [1000000n],
      [1000001n],
      [1700000000000000n],
      [2147483647999999n],
    ]);
  });

  it('places NULL before every non-NULL value', () => {
    const nullableCases: [ColumnSpec, unknown][] = [
      [{ mysqlType: 'TINYINT', nullable: true }, -128],
      [{ mysqlType: 'INT', nullable: true }, -2147483648],
      [{ mysqlType: 'BIGINT', unsigned: true, nullable: true }, 0n],
      [{ mysqlType: 'BIT', length: 9, nullable: true }, 0],
      [{ mysqlType: 'BIT', length: 64, nullable: true }, 0n],
      [
        { mysqlType: 'DECIMAL', precision: 4, scale: 2, nullable: true },
        -99.99,
      ],
      [
        { mysqlType: 'DECIMAL', precision: 16, scale: 2, nullable: true },
        -(10n ** 16n - 1n),
      ],
      [{ mysqlType: 'FLOAT', nullable: true }, -3e38],
      [{ mysqlType: 'DOUBLE', nullable: true }, -Number.MAX_VALUE],
      [{ mysqlType: 'DATE', nullable: true }, epochDay(1000, 1, 1)],
      [{ mysqlType: 'DATETIME', nullable: true }, utcMicros(1000, 1, 1)],
      [{ mysqlType: 'TIME', nullable: true }, -3020399000000],
      [{ mysqlType: 'TIMESTAMP', nullable: true }, 1000000n],
      [{ mysqlType: 'YEAR', nullable: true }, 1901],
      [
        {
          mysqlType: 'CHAR',
          collation: 'utf8mb4_0900_ai_ci',
          length: 4,
          nullable: true,
        },
        '',
      ],
      [
        {
          mysqlType: 'CHAR',
          collation: 'ascii_bin',
          length: 4,
          nullable: true,
        },
        '',
      ],
      [{ mysqlType: 'VARBINARY', length: 4, nullable: true }, Buffer.alloc(0)],
    ];
    for (const [column, minimal] of nullableCases) {
      ordered(single(column), [[null], [minimal]]);
    }
  });

  it('orders binary values with embedded NULs and 00 escapes', () => {
    const bin = (...bytes: number[]): Buffer => Buffer.from(bytes);
    ordered(single({ mysqlType: 'VARBINARY', length: 8 }), [
      [bin()],
      [bin(0)],
      [bin(0, 0)],
      [bin(0, 1)],
      [bin(1)],
      [bin(1, 0)],
      [bin(0x61)],
      [bin(0x61, 0)],
      [bin(0x61, 0x01)],
    ]);
  });

  it('orders character values under every collation', () => {
    const collations = [
      'ascii_bin',
      'ascii_general_ci',
      'utf8mb4_0900_bin',
      'utf8mb4_0900_ai_ci',
      'utf8mb4_0900_as_ci',
      'utf8mb4_0900_as_cs',
    ] as const;
    for (const collation of collations) {
      ordered(single({ mysqlType: 'VARCHAR', collation, length: 8 }), [
        [''],
        ['a'],
        ['a '],
        ['a  '],
        ['b'],
      ]);
    }
  });

  it('keeps NUL and space distinct in the binary and ASCII binary collations', () => {
    for (const collation of ['ascii_bin', 'utf8mb4_0900_bin'] as const) {
      ordered(single({ mysqlType: 'CHAR', collation, length: 8 }), [
        [''],
        ['\0'],
        ['a'],
        ['a\0'],
        ['a '],
        ['a  '],
        ['b'],
      ]);
    }
  });

  it('treats embedded NULs as ignorable and keeps case-insensitive collations equal', () => {
    for (const collation of [
      'utf8mb4_0900_ai_ci',
      'utf8mb4_0900_as_ci',
      'utf8mb4_0900_as_cs',
    ] as const) {
      ordered(
        single({ mysqlType: 'CHAR', collation, length: 8 }),
        [['a'], ['a\0']],
        '='
      );
    }
    ordered(
      single({ mysqlType: 'CHAR', collation: 'utf8mb4_0900_ai_ci', length: 8 }),
      [['a'], ['á']],
      '='
    );
    ordered(
      single({ mysqlType: 'CHAR', collation: 'utf8mb4_0900_as_ci', length: 8 }),
      [['a'], ['á']],
      '<'
    );
    ordered(
      single({ mysqlType: 'CHAR', collation: 'utf8mb4_0900_as_cs', length: 8 }),
      [['a'], ['A'], ['á']],
      '<'
    );
    ordered(
      single({ mysqlType: 'CHAR', collation: 'ascii_general_ci', length: 8 }),
      [['A'], ['a']],
      '='
    );
  });

  it('orders composite keys by first column, then second on a tie', () => {
    const encode = btreeOf(
      { mysqlType: 'TINYINT', nullable: true },
      { mysqlType: 'INT' }
    );
    ordered(encode, [
      [null, 5],
      [-128, 1],
      [-128, 2],
      [-1, 0],
      [0, -5],
    ]);
  });

  it('orders composite keys with a nullable last column', () => {
    const encode = btreeOf(
      { mysqlType: 'INT' },
      { mysqlType: 'TINYINT', nullable: true }
    );
    ordered(encode, [
      [1, null],
      [1, -128],
      [1, 0],
      [2, null],
    ]);
  });

  it('orders composite keys with variable and nullable components', () => {
    const encode = btreeOf(
      { mysqlType: 'VARBINARY', length: 4, nullable: true },
      { mysqlType: 'CHAR', collation: 'ascii_bin', length: 4 },
      { mysqlType: 'DOUBLE', nullable: true }
    );
    ordered(encode, [
      [null, 'a', null],
      [Buffer.alloc(0), 'a', null],
      [Buffer.alloc(0), 'a', -1],
      [Buffer.alloc(0), 'a', 1],
      [Buffer.alloc(0), 'b', null],
      [Buffer.from([1]), '', null],
    ]);
  });

  it('carries the TX_ID across byte boundaries and beyond the safe integer range', () => {
    const encode = single({ mysqlType: 'TINYINT' });
    const txIds: (number | bigint)[] = [
      0,
      255,
      256,
      65535,
      65536,
      2 ** 32 - 1,
      2 ** 32,
      2 ** 53 - 1,
      2n ** 53n,
      2n ** 53n + 1n,
      U64_MAX,
    ];
    const chain: Chain = txIds.map((txId) => [
      label(txId),
      encode([7], txId, 0),
    ]);
    expectAscending(chain, '<');
  });

  it('treats number and bigint TX_ID values of the same magnitude identically', () => {
    const encode = single({ mysqlType: 'INT' });
    expect(hex(encode([1], 255, 3))).to.equal(hex(encode([1], 255n, 3)));
    expect(hex(encode([1], 2 ** 40, 3))).to.equal(
      hex(encode([1], 2n ** 40n, 3))
    );
  });

  it('orders change ordinals and reproduces a key when an ordinal is retried', () => {
    const encode = single({ mysqlType: 'BIGINT', unsigned: true });
    const ordinals = [0, 1, 255, 256, 0xffffffff];
    const chain: Chain = ordinals.map((ordinal) => [
      String(ordinal),
      encode([5n], 42, ordinal),
    ]);
    expectAscending(chain, '<');
    for (const ordinal of ordinals) {
      expect(hex(encode([5n], 42, ordinal))).to.equal(
        hex(encode([5n], 42, ordinal))
      );
    }
  });
});

describe('BTREE encoder validation', () => {
  it('rejects a tuple whose budget exceeds the BTREE limit at construction', () => {
    const plan = planIndex({
      indexType: 'BTREE',
      columns: [{ mysqlType: 'VARBINARY', length: 600 }],
    });
    expect(() => createBtreeEncoder(plan)).to.throw(RangeError);
  });

  it('rejects a HASH plan', () => {
    const plan = planIndex({
      indexType: 'HASH',
      unique: true,
      columns: [{ mysqlType: 'INT' }],
    });
    expect(() => createBtreeEncoder(plan)).to.throw(TypeError);
  });
});

describe('BTREE encoder ownership', () => {
  it('keeps earlier keys unchanged across many calls with alternating lengths', () => {
    const { plan, encode } = build(
      { mysqlType: 'VARBINARY', length: 300 },
      { mysqlType: 'INT', nullable: true }
    );
    const kept: [Buffer, string][] = [];
    for (let i = 0; i < 3000; i++) {
      const payload = Buffer.alloc(i % 2 === 0 ? 250 : 3, i & 0xff);
      const key = encode([payload, i % 3 === 0 ? null : i], BigInt(i), i);
      expect(key.length).to.be.at.most(plan.maxBytes);
      kept.push([key, hex(key)]);
    }
    for (const [key, snapshot] of kept) {
      expect(hex(key)).to.equal(snapshot);
    }
  });

  it('copies binary input so later mutation does not change a returned key', () => {
    const encode = single({ mysqlType: 'VARBINARY', length: 4 });
    const input = Buffer.from([1, 2, 3]);
    const key = encode([input], 1, 0);
    const before = hex(key);
    input.fill(0xee);
    expect(hex(key)).to.equal(before);
    expect(hex(encode([Buffer.from([1, 2, 3])], 1, 0))).to.equal(before);
  });

  it('interleaves two encoders without changing either result', () => {
    const fixed = build({ mysqlType: 'INT' }, { mysqlType: 'BIGINT' });
    const variable = build(
      { mysqlType: 'VARBINARY', length: 16 },
      { mysqlType: 'INT', nullable: true }
    );
    const a: Buffer[] = [];
    const b: Buffer[] = [];
    for (let i = 0; i < 200; i++) {
      a.push(fixed.encode([i - 100, BigInt(i)], i, i));
      b.push(variable.encode([Buffer.alloc(i % 16, i), null], i, i));
    }
    for (let i = 0; i < 200; i++) {
      expect(hex(a[i] ?? new Uint8Array())).to.equal(
        hex(fixed.encode([i - 100, BigInt(i)], i, i))
      );
      expect(hex(b[i] ?? new Uint8Array())).to.equal(
        hex(variable.encode([Buffer.alloc(i % 16, i), null], i, i))
      );
    }
  });
});

describe('BTREE encoder seeded reference comparison', () => {
  it('matches an independent bigint reference for signed and unsigned integers', () => {
    const next = rng(0x1234);
    const widths: [string, number, boolean][] = [
      ['TINYINT', 1, true],
      ['SMALLINT', 2, true],
      ['MEDIUMINT', 3, true],
      ['INT', 4, true],
      ['TINYINT', 1, false],
      ['INT', 4, false],
    ];
    for (const [type, width, signed] of widths) {
      const column: ColumnSpec = signed
        ? { mysqlType: type as 'TINYINT', nullable: false }
        : { mysqlType: type as 'TINYINT', unsigned: true };
      const { plan, encode } = build(column);
      const span = 2 ** (8 * width);
      for (let i = 0; i < 300; i++) {
        const raw = Math.floor(next() * span);
        const value = signed ? raw - span / 2 : raw;
        const payload = signed
          ? hexOfBig(BigInt(value) + 2n ** BigInt(8 * width - 1), width)
          : hexOfBig(BigInt(value), width);
        const txId = randomBits(next, 8);
        const ordinal = Math.floor(next() * 0x100000000);
        const key = encode([value], txId, ordinal);
        expect(key.length).to.be.at.most(plan.maxBytes);
        expect(hex(key)).to.equal(
          `01${payload}${referenceSuffix(txId, ordinal)}`
        );
      }
    }
    const bigSigned = single({ mysqlType: 'BIGINT' });
    const bigUnsigned = single({ mysqlType: 'BIGINT', unsigned: true });
    for (let i = 0; i < 300; i++) {
      const bits = randomBits(next, 8);
      const txId = randomBits(next, 8);
      const ordinal = Math.floor(next() * 0x100000000);
      const signedValue = bits - 2n ** 63n;
      expect(hex(bigSigned([signedValue], txId, ordinal))).to.equal(
        `01${hexOfBig(bits, 8)}${referenceSuffix(txId, ordinal)}`
      );
      expect(hex(bigUnsigned([bits], txId, ordinal))).to.equal(
        `01${hexOfBig(bits, 8)}${referenceSuffix(txId, ordinal)}`
      );
    }
  });

  it('matches an independent reference for BIT values on both paths', () => {
    const next = rng(0x5678);
    for (const length of [1, 9, 53, 54, 57, 64]) {
      const { plan, encode } = build({ mysqlType: 'BIT', length });
      const width = Math.ceil(length / 8);
      for (let i = 0; i < 200; i++) {
        const bits = randomBits(next, 8) % 2n ** BigInt(length);
        const value: number | bigint = length >= 54 ? bits : Number(bits);
        const txId = randomBits(next, 8);
        const ordinal = Math.floor(next() * 0x100000000);
        const key = encode([value], txId, ordinal);
        expect(key.length).to.be.at.most(plan.maxBytes);
        expect(hex(key)).to.equal(
          `01${hexOfBig(bits, width)}${referenceSuffix(txId, ordinal)}`
        );
      }
    }
  });

  it('matches an independent reference for DOUBLE values', () => {
    const next = rng(0x9abc);
    const { plan, encode } = build({ mysqlType: 'DOUBLE' });
    const view = new DataView(new ArrayBuffer(8));
    for (let i = 0; i < 500; i++) {
      for (let j = 0; j < 8; j++) {
        view.setUint8(j, Math.floor(next() * 256));
      }
      const value = view.getFloat64(0);
      if (!Number.isFinite(value)) continue;
      const txId = randomBits(next, 8);
      const ordinal = Math.floor(next() * 0x100000000);
      const key = encode([value], txId, ordinal);
      expect(key.length).to.be.at.most(plan.maxBytes);
      expect(hex(key)).to.equal(
        `01${referenceDouble(value)}${referenceSuffix(txId, ordinal)}`
      );
    }
  });

  it('matches an independent reference for binary values', () => {
    const next = rng(0xdef0);
    const alphabet = [0, 0, 0, 1, 0x61, 0xff];
    const { plan, encode } = build({ mysqlType: 'VARBINARY', length: 16 });
    for (let i = 0; i < 300; i++) {
      const length = Math.floor(next() * 17);
      const bytes = Array.from({ length }, () => {
        const pick = alphabet[Math.floor(next() * alphabet.length)];
        return pick ?? 0;
      });
      const txId = randomBits(next, 8);
      const ordinal = Math.floor(next() * 0x100000000);
      const key = encode([Buffer.from(bytes)], txId, ordinal);
      expect(key.length).to.be.at.most(plan.maxBytes);
      const payload = bytes
        .map((b) => (b === 0 ? '00ff' : b.toString(16).padStart(2, '0')))
        .join('');
      expect(hex(key)).to.equal(
        `01${payload}0000${referenceSuffix(txId, ordinal)}`
      );
    }
  });

  it('keeps every returned key within the declared maximum for mixed composite tuples', () => {
    const next = rng(0x7777);
    const { plan, encode } = build(
      {
        mysqlType: 'CHAR',
        collation: 'utf8mb4_0900_ai_ci',
        length: 6,
        nullable: true,
      },
      { mysqlType: 'VARBINARY', length: 10, nullable: true },
      { mysqlType: 'DECIMAL', precision: 16, scale: 0 },
      { mysqlType: 'DATETIME' }
    );
    const strings = ['', 'a', 'ab\0', 'Zz', 'éé', '\u{1F600}'];
    for (let i = 0; i < 300; i++) {
      const s = strings[Math.floor(next() * strings.length)] ?? '';
      const bytes = Buffer.alloc(
        Math.floor(next() * 11),
        Math.floor(next() * 256)
      );
      const dec = 10n ** 16n - 1n;
      const dt =
        utcMicros(1970, 1, 1) + BigInt(Math.floor(next() * 1e9)) * 1000n;
      const key = encode(
        [
          i % 4 === 0 ? null : s,
          i % 5 === 0 ? null : bytes,
          dec - BigInt(i),
          dt,
        ],
        BigInt(i),
        i
      );
      expect(key.length).to.be.at.most(plan.maxBytes);
    }
  });
});

import { describe, it } from 'mocha';
import { expect } from 'chai';
import { createHash } from 'node:crypto';
import type { IndexSpec } from '../src/index';
import { createHashEncoder } from '../src/hash_encoder';
import { planIndex, type HashPlan, type IndexPlan } from '../src/index_plan';
import { expectAscending } from './order';

type Column = Record<string, unknown>;
type Encoded = number | bigint | string | Buffer;
type Encode = (values: unknown[], encodedPrimaryKey?: unknown) => Encoded;

function keyEncoder(plan: IndexPlan): Encode {
  const encoder = createHashEncoder(plan);
  return (values, encodedPrimaryKey) =>
    encoder(values, 0, 0, encodedPrimaryKey)[0];
}

function encoderFor(...columns: Column[]): Encode {
  return keyEncoder(
    planIndex({
      indexType: 'HASH',
      unique: true,
      columns,
    } as unknown as IndexSpec)
  );
}

function bufferOf(
  encode: Encode,
  values: unknown[],
  encodedPrimaryKey?: unknown
): Buffer {
  const out = encode(values, encodedPrimaryKey);
  if (!Buffer.isBuffer(out)) {
    throw new TypeError('expected a Buffer result');
  }
  return out;
}

function hashPlanOf(columns: Column[], unique: boolean): HashPlan {
  const plan = planIndex({
    indexType: 'HASH',
    unique,
    columns,
  } as unknown as IndexSpec);
  if (plan.indexType !== 'HASH') {
    throw new TypeError('expected a HASH plan');
  }
  return plan;
}

function sha(...parts: Buffer[]): Buffer {
  const hash = createHash('sha256');
  for (const part of parts) {
    hash.update(part);
  }
  return hash.digest();
}

function u32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

function i32(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n, 0);
  return b;
}

function i64(n: bigint): Buffer {
  const b = Buffer.alloc(8);
  b.writeBigInt64LE(n, 0);
  return b;
}

function f64(n: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(n, 0);
  return b;
}

function str(collation: string, length: number): Column {
  return { mysqlType: 'VARCHAR', collation, length };
}

const INT = { mysqlType: 'INT' };
const NULLABLE_INT = { mysqlType: 'INT', nullable: true };

describe('createHashEncoder non-unique index', () => {
  it('returns the unique encoder key for the same non-NULL values', () => {
    const columns = [{ mysqlType: 'VARBINARY', length: 40 }];
    const unique = encoderFor(...columns);
    const nonUnique = createHashEncoder(hashPlanOf(columns, false));
    const value = [Buffer.from('nonunique key')];
    const [key, indexTxId] = nonUnique(value, 7, 3);
    expect(bufferOf(unique, value).equals(key as Buffer)).to.equal(true);
    expect(Buffer.isBuffer(indexTxId)).to.equal(true);
  });

  it('returns the unique encoder key for NULL values with the primary key', () => {
    const columns = [{ mysqlType: 'INT', nullable: true }];
    const unique = encoderFor(...columns);
    const nonUnique = createHashEncoder(hashPlanOf(columns, false));
    const pk = Buffer.from([5]);
    const [key] = nonUnique([null], 7, 3, pk);
    expect(bufferOf(unique, [null], pk).equals(key as Buffer)).to.equal(true);
  });

  it('orders indexTxId by txId then changeOrdinal', () => {
    const encode = createHashEncoder(hashPlanOf([{ mysqlType: 'INT' }], false));
    const chain: [string, Uint8Array][] = [
      ['a', encode([1], 1, 5)[1] as Buffer],
      ['b', encode([1], 1, 6)[1] as Buffer],
      ['c', encode([1], 2, 0)[1] as Buffer],
      ['d', encode([1], 2 ** 33, 0)[1] as Buffer],
    ];
    expectAscending(chain, '<');
  });
});

describe('createHashEncoder unique index tuple', () => {
  it('returns the txId passed in as the second element', () => {
    const encode = createHashEncoder(hashPlanOf([INT], true));
    expect(encode([1], 42, 0)[1]).to.equal(42);
    expect(encode([1], 2n ** 64n - 1n, 0)[1]).to.equal(2n ** 64n - 1n);
  });
});

describe('createHashEncoder result representation', () => {
  it('returns bigint for BIGINT and SERIAL and keeps the type at the extremes', () => {
    const signed = encoderFor({ mysqlType: 'BIGINT' });
    const unsigned = encoderFor({ mysqlType: 'BIGINT', unsigned: true });
    const serial = encoderFor({ mysqlType: 'SERIAL' });
    for (const v of [-(2n ** 63n), -1n, 0n, 2n ** 63n - 1n]) {
      expect(signed([v])).to.be.a('bigint');
    }
    for (const v of [0n, 1n, 2n ** 64n - 1n]) {
      expect(unsigned([v])).to.be.a('bigint');
      expect(serial([v])).to.be.a('bigint');
    }
    expect(unsigned([0n])).to.equal(0n);
    expect(signed([-1n])).to.equal(-1n);
  });

  it('returns number for smaller integers and keeps BOOL values distinct', () => {
    const bool = encoderFor({ mysqlType: 'BOOL' });
    const results = [-1, 0, 1, 2].map((v) => bool([v]));
    for (const r of results) {
      expect(r).to.be.a('number');
    }
    expect(new Set(results).size).to.equal(4);
    expect(encoderFor({ mysqlType: 'SMALLINT' })([-5])).to.equal(-5);
  });

  it('selects number for BIT up to 53 bits and bigint above', () => {
    expect(
      encoderFor({ mysqlType: 'BIT', length: 53 })([Number.MAX_SAFE_INTEGER])
    ).to.be.a('number');
    for (const length of [54, 57, 64]) {
      const encode = encoderFor({ mysqlType: 'BIT', length });
      expect(encode([0n])).to.be.a('bigint');
      expect(encode([1n])).to.be.a('bigint');
    }
  });

  it('returns number for FLOAT rounded to binary32 and for DOUBLE', () => {
    const float = encoderFor({ mysqlType: 'FLOAT' });
    expect(float([0.1])).to.equal(Math.fround(0.1));
    expect(Object.is(float([-0]), 0)).to.equal(true);
    const double = encoderFor({ mysqlType: 'DOUBLE' });
    expect(double([0.1])).to.equal(0.1);
    expect(Object.is(double([-0]), 0)).to.equal(true);
  });

  it('returns number for DECIMAL at precision 15 and a Buffer at 16 and above', () => {
    const small = encoderFor({ mysqlType: 'DECIMAL', precision: 15, scale: 2 });
    expect(small([1.5])).to.equal(1.5);
    expect(small([-1.5])).to.equal(-1.5);
    expect(small([0])).to.equal(0);
    expect(Object.is(small([-0]), 0)).to.equal(true);
    for (const precision of [16, 38, 39, 65]) {
      const wide = encoderFor({ mysqlType: 'DECIMAL', precision, scale: 0 });
      for (const v of [150n, -150n, 0n]) {
        expect(Buffer.isBuffer(wide([v]))).to.equal(true);
      }
    }
    const p16 = encoderFor({ mysqlType: 'DECIMAL', precision: 16, scale: 2 });
    expect(bufferOf(p16, [0n]).length).to.be.greaterThan(0);
  });

  it('returns equal Buffers for a repeated wide DECIMAL value and does not share storage', () => {
    const wide = encoderFor({ mysqlType: 'DECIMAL', precision: 38, scale: 0 });
    expect(bufferOf(wide, [0n]).equals(bufferOf(wide, [0n]))).to.equal(true);
    const first = bufferOf(wide, [5n]);
    const second = bufferOf(wide, [5n]);
    first[0] = 0xff;
    expect(second.equals(bufferOf(wide, [5n]))).to.equal(true);
  });

  it('encodes a wide DECIMAL as signed little-endian two complement', () => {
    const encode = encoderFor({
      mysqlType: 'DECIMAL',
      precision: 16,
      scale: 2,
    });
    expect(bufferOf(encode, [-1n]).equals(Buffer.alloc(7, 0xff))).to.equal(
      true
    );
    expect(
      bufferOf(encode, [150n]).equals(Buffer.from('96000000000000', 'hex'))
    ).to.equal(true);
  });
});

describe('createHashEncoder direct strings and binary', () => {
  it('returns a string for a value under the ascii column threshold and a Buffer for a column at it', () => {
    const under = encoderFor(str('ascii_bin', 31));
    expect(under(['a'.repeat(31)])).to.be.a('string');
    const at = encoderFor(str('ascii_bin', 32));
    expect(Buffer.isBuffer(at(['a'.repeat(31)]))).to.equal(true);
    expect(Buffer.isBuffer(at(['a'.repeat(32)]))).to.equal(true);
  });

  it('returns a string under the utf8mb4 threshold and a Buffer at it', () => {
    const under = encoderFor(str('utf8mb4_0900_ai_ci', 7));
    expect(under(['é'.repeat(7)])).to.be.a('string');
    const at = encoderFor(str('utf8mb4_0900_ai_ci', 8));
    expect(Buffer.isBuffer(at(['é'.repeat(8)]))).to.equal(true);
  });

  it('returns a direct binary result as a copy', () => {
    const encode = encoderFor({ mysqlType: 'VARBINARY', length: 2048 });
    const input = Buffer.from([1, 2, 3]);
    const key = bufferOf(encode, [input]);
    input[0] = 9;
    expect(key.equals(Buffer.from([1, 2, 3]))).to.equal(true);
  });

  it('digests binary above the direct limit', () => {
    const direct = encoderFor({ mysqlType: 'VARBINARY', length: 2048 });
    const digest = encoderFor({ mysqlType: 'VARBINARY', length: 2049 });
    expect(bufferOf(direct, [Buffer.alloc(2048, 1)]).length).to.be.greaterThan(
      0
    );
    expect(bufferOf(digest, [Buffer.alloc(2049, 1)]).length).to.equal(32);
  });
});

describe('createHashEncoder digest equality and framing', () => {
  it('matches the reference SHA-256 for a composite of NOT NULL integers', () => {
    const encode = encoderFor(INT, INT);
    expect(bufferOf(encode, [1, 2]).equals(sha(i32(1), i32(2)))).to.equal(true);
  });

  it('matches the reference for a nullable single INT with the present marker', () => {
    const encode = encoderFor(NULLABLE_INT);
    expect(
      bufferOf(encode, [1], 0).equals(sha(Buffer.from([1]), i32(1)))
    ).to.equal(true);
  });

  it('matches the reference for NULL with a number primary key', () => {
    const encode = encoderFor(NULLABLE_INT);
    const expected = sha(Buffer.from([0]), f64(10));
    expect(bufferOf(encode, [null], 10).equals(expected)).to.equal(true);
    expect(bufferOf(encode, [null], 11).equals(expected)).to.equal(false);
    expect(bufferOf(encode, [null], '10').equals(expected)).to.equal(false);
  });

  it('matches the reference for a variable component with its length prefix', () => {
    const encode = encoderFor(str('ascii_bin', 10), str('ascii_bin', 10));
    const expected = sha(u32(2), Buffer.from('ab'), u32(1), Buffer.from('c'));
    expect(bufferOf(encode, ['ab', 'c']).equals(expected)).to.equal(true);
  });

  it('distinguishes variable-length splits', () => {
    const encode = encoderFor(str('ascii_bin', 10), str('ascii_bin', 10));
    expect(
      bufferOf(encode, ['ab', 'c']).equals(bufferOf(encode, ['a', 'bc']))
    ).to.equal(false);
  });

  it('keeps trailing spaces significant and NULL distinct from empty', () => {
    const plain = encoderFor(str('ascii_bin', 40));
    expect(bufferOf(plain, ['a']).equals(bufferOf(plain, ['a ']))).to.equal(
      false
    );
    const nullable = encoderFor({ ...str('ascii_bin', 40), nullable: true });
    expect(
      bufferOf(nullable, [''], 'pk').equals(bufferOf(nullable, [null], 'pk'))
    ).to.equal(false);
  });

  it('treats case and accent variants as equal under folding collations', () => {
    const ai = encoderFor(str('utf8mb4_0900_ai_ci', 40));
    expect(bufferOf(ai, ['Á']).equals(bufferOf(ai, ['a']))).to.equal(true);
    const as = encoderFor(str('utf8mb4_0900_as_ci', 40));
    expect(bufferOf(as, ['Á']).equals(bufferOf(as, ['á']))).to.equal(true);
    expect(bufferOf(as, ['a']).equals(bufferOf(as, ['á']))).to.equal(false);
    const ascii = encoderFor(str('ascii_general_ci', 40));
    expect(bufferOf(ascii, ['abc']).equals(bufferOf(ascii, ['ABC']))).to.equal(
      true
    );
  });

  it('keeps case distinct under a binary collation', () => {
    const bin = encoderFor(str('utf8mb4_0900_bin', 40));
    expect(bufferOf(bin, ['a']).equals(bufferOf(bin, ['A']))).to.equal(false);
  });

  it('ignores the primary key when every column is non-NULL', () => {
    const encode = encoderFor(NULLABLE_INT, INT);
    expect(
      bufferOf(encode, [1, 2], 10).equals(bufferOf(encode, [1, 2], 11))
    ).to.equal(true);
    const plain = encoderFor(INT, INT);
    expect(bufferOf(plain, [1, 2]).equals(bufferOf(plain, [1, 2]))).to.equal(
      true
    );
  });

  it('uses the primary key once for a tuple with several NULLs', () => {
    const encode = encoderFor(NULLABLE_INT, NULLABLE_INT);
    const a = bufferOf(encode, [null, null], Buffer.from([1]));
    const b = bufferOf(encode, [null, null], Buffer.from([2]));
    expect(a.equals(b)).to.equal(false);
    expect(bufferOf(encode, [null, null], Buffer.from([1])).equals(a)).to.equal(
      true
    );
  });

  it('handles nullable columns in the first and last positions', () => {
    const first = encoderFor(NULLABLE_INT, INT);
    const last = encoderFor(INT, NULLABLE_INT);
    expect(
      bufferOf(first, [null, 2], 1).equals(bufferOf(first, [null, 2], 2))
    ).to.equal(false);
    expect(
      bufferOf(last, [2, null], 1).equals(bufferOf(last, [2, null], 2))
    ).to.equal(false);
    expect(
      bufferOf(first, [1, 2], 1).equals(bufferOf(first, [1, 2], 2))
    ).to.equal(true);
    expect(
      bufferOf(last, [2, 1], 1).equals(bufferOf(last, [2, 1], 1))
    ).to.equal(true);
  });

  it('feeds a bigint primary key as eight little-endian bytes', () => {
    const encode = encoderFor(NULLABLE_INT);
    const key = bufferOf(encode, [null], 2n ** 64n - 1n);
    expect(key.equals(sha(Buffer.from([0]), Buffer.alloc(8, 0xff)))).to.equal(
      true
    );
    expect(bufferOf(encode, [null], -1n).equals(key)).to.equal(true);
  });

  it('feeds a Buffer primary key verbatim including zero bytes', () => {
    const encode = encoderFor(NULLABLE_INT);
    const pk = Buffer.from([0, 0, 1]);
    expect(
      bufferOf(encode, [null], pk).equals(sha(Buffer.from([0]), pk))
    ).to.equal(true);
  });

  it('treats signed zero as equal in a composite double', () => {
    const encode = encoderFor(NULLABLE_INT, {
      mysqlType: 'DOUBLE',
      nullable: true,
    });
    expect(
      bufferOf(encode, [1, -0], 1).equals(bufferOf(encode, [1, 0], 1))
    ).to.equal(true);
  });

  it('encodes DATE, DATETIME and YEAR components in the hash', () => {
    const date = encoderFor({ mysqlType: 'DATE' }, INT);
    expect(bufferOf(date, [0, 0]).equals(sha(i32(0), i32(0)))).to.equal(true);
    const datetime = encoderFor(
      { mysqlType: 'DATETIME' },
      { mysqlType: 'YEAR' }
    );
    expect(
      bufferOf(datetime, [-1n, 2024]).equals(sha(i64(-1n), i32(2024)))
    ).to.equal(true);
  });
});

describe('createHashEncoder value domains', () => {
  it('accepts TIME endpoints', () => {
    const encode = encoderFor({ mysqlType: 'TIME' }, INT);
    expect(() => encode([3020399000000, 1])).to.not.throw();
    expect(() => encode([-3020399000000, 1])).to.not.throw();
  });
});

describe('createHashEncoder seeded digest cross-check', () => {
  type Kind = 'int' | 'bigint' | 'str' | 'bin' | 'wide';
  interface Shape {
    kind: Kind;
    nullable: boolean;
    spec: Column;
  }

  const SHAPES: Shape[] = [
    { kind: 'int', nullable: false, spec: INT },
    { kind: 'int', nullable: true, spec: NULLABLE_INT },
    {
      kind: 'bigint',
      nullable: true,
      spec: { mysqlType: 'BIGINT', unsigned: true, nullable: true },
    },
    { kind: 'str', nullable: false, spec: str('ascii_bin', 300) },
    {
      kind: 'str',
      nullable: true,
      spec: { ...str('utf8mb4_0900_bin', 300), nullable: true },
    },
    {
      kind: 'bin',
      nullable: true,
      spec: { mysqlType: 'VARBINARY', length: 3000, nullable: true },
    },
    {
      kind: 'bin',
      nullable: false,
      spec: { mysqlType: 'VARBINARY', length: 3000 },
    },
    {
      kind: 'wide',
      nullable: true,
      spec: { mysqlType: 'DECIMAL', precision: 30, scale: 2, nullable: true },
    },
  ];

  function rng(seed: number): () => number {
    let state = seed >>> 0;
    return () => {
      state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
      return state / 0x100000000;
    };
  }

  function randomText(next: () => number, maxLength: number): string {
    const length = Math.floor(next() * (maxLength + 1));
    let text = '';
    for (let i = 0; i < length; i++) {
      text += String.fromCharCode(32 + Math.floor(next() * 95));
    }
    return text;
  }

  function randomBytes(next: () => number, maxLength: number): Buffer {
    const length = Math.floor(next() * (maxLength + 1));
    const out = Buffer.alloc(length);
    for (let i = 0; i < length; i++) {
      out[i] = Math.floor(next() * 256);
    }
    return out;
  }

  function randomValue(shape: Shape, next: () => number): unknown {
    if (shape.nullable && next() < 0.3) {
      return null;
    }
    switch (shape.kind) {
      case 'int':
        return Math.floor(next() * 2 ** 32) - 2 ** 31;
      case 'bigint':
        return BigInt.asUintN(
          64,
          (BigInt(Math.floor(next() * 2 ** 32)) << 32n) |
            BigInt(Math.floor(next() * 2 ** 32))
        );
      case 'str':
        return randomText(next, 300);
      case 'bin':
        return randomBytes(next, 3000);
      case 'wide':
        return (
          (BigInt(Math.floor(next() * 2 ** 32)) << 64n) -
          (1n << 90n) +
          BigInt(Math.floor(next() * 2 ** 32))
        );
    }
  }

  function referenceFrame(shape: Shape, value: unknown): Buffer[] {
    const parts: Buffer[] = [];
    if (shape.nullable) {
      parts.push(Buffer.from([value === null ? 0 : 1]));
      if (value === null) {
        return parts;
      }
    }
    switch (shape.kind) {
      case 'int': {
        const b = Buffer.alloc(4);
        b.writeInt32LE(value as number, 0);
        parts.push(b);
        break;
      }
      case 'bigint': {
        const b = Buffer.alloc(8);
        b.writeBigUInt64LE(value as bigint, 0);
        parts.push(b);
        break;
      }
      case 'str': {
        const bytes = Buffer.from(value as string, 'utf8');
        const len = Buffer.alloc(4);
        len.writeUInt32LE(bytes.length, 0);
        parts.push(len, bytes);
        break;
      }
      case 'bin': {
        const bytes = value as Buffer;
        const len = Buffer.alloc(4);
        len.writeUInt32LE(bytes.length, 0);
        parts.push(len, bytes);
        break;
      }
      case 'wide': {
        const b = Buffer.alloc(13);
        let rest = BigInt.asUintN(104, value as bigint);
        for (let i = 0; i < 13; i++) {
          b[i] = Number(rest & 0xffn);
          rest >>= 8n;
        }
        parts.push(b);
        break;
      }
    }
    return parts;
  }

  function referencePrimaryKey(pk: unknown): Buffer {
    if (Buffer.isBuffer(pk)) {
      return pk;
    }
    if (typeof pk === 'string') {
      return Buffer.from(pk, 'utf8');
    }
    const b = Buffer.alloc(8);
    if (typeof pk === 'bigint') {
      b.writeBigUInt64LE(BigInt.asUintN(64, pk), 0);
    } else {
      b.writeDoubleLE((pk as number) === 0 ? 0 : (pk as number), 0);
    }
    return b;
  }

  function referenceDigest(
    shapes: readonly Shape[],
    values: readonly unknown[],
    pk: unknown
  ): Buffer {
    const parts: Buffer[] = [];
    shapes.forEach((shape, i) => {
      parts.push(...referenceFrame(shape, values[i]));
    });
    if (values.some((value) => value === null)) {
      parts.push(referencePrimaryKey(pk));
    }
    const hash = createHash('sha256');
    for (const part of parts) {
      hash.update(part);
    }
    return hash.digest();
  }

  it('matches a node:crypto reference over seeded random tuples', () => {
    const next = rng(20260);
    const tuples = [
      [SHAPES[0], SHAPES[1], SHAPES[3]],
      [SHAPES[4], SHAPES[5], SHAPES[1], SHAPES[2]],
      [SHAPES[6], SHAPES[3]],
      [SHAPES[7], SHAPES[4], SHAPES[1]],
      [SHAPES[5], SHAPES[5], SHAPES[5]],
    ] as Shape[][];
    const pks: unknown[] = [
      Buffer.from([0, 0, 1]),
      'pk-text',
      10,
      -0,
      2n ** 64n - 1n,
      -(2n ** 63n),
    ];
    for (const shapes of tuples) {
      const encode = keyEncoder(
        planIndex({
          indexType: 'HASH',
          unique: true,
          columns: shapes.map((s) => s.spec),
        } as unknown as IndexSpec)
      );
      for (let round = 0; round < 60; round++) {
        const values = shapes.map((s) => randomValue(s, next));
        const pk = pks[round % pks.length];
        const actual = bufferOf(encode, values, pk);
        expect(actual.equals(referenceDigest(shapes, values, pk))).to.equal(
          true
        );
      }
    }
  });
});

describe('createHashEncoder seven-byte BIT after a workspace-filling frame', () => {
  it('hashes BIT(56) the same as its seven little-endian bytes', () => {
    const encode = keyEncoder(
      planIndex({
        indexType: 'HASH',
        unique: true,
        columns: [
          { mysqlType: 'VARBINARY', length: 1100 },
          { mysqlType: 'BIT', length: 56 },
        ],
      })
    );
    const value = (1n << 56n) - 1n;
    for (const size of [0, 1, 1012, 1013, 1014, 1100]) {
      const bytes = Buffer.alloc(size, 7);
      const prefix = Buffer.alloc(4);
      prefix.writeUInt32LE(size);
      const bit = Buffer.alloc(7);
      for (let i = 0; i < 7; i++)
        bit[i] = Number((value >> BigInt(8 * i)) & 0xffn);
      const expected = createHash('sha256')
        .update(Buffer.concat([prefix, bytes, bit]))
        .digest();
      expect(bufferOf(encode, [bytes, value]).equals(expected)).to.equal(true);
    }
  });
});

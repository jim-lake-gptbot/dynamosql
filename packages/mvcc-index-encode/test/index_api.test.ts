import { expect } from 'chai';
import { describe, it } from 'mocha';

import {
  createIndexEncoder,
  getMaxIndexBytes,
  type IndexSpec,
} from '../src/index';
import { expectAscending, expectSameOrder } from './order';

type Column = Record<string, unknown>;
type Btree = (
  values: readonly unknown[],
  txId: number | bigint,
  changeOrdinal: number
) => Buffer;
type Hash = (
  values: readonly unknown[],
  encodedPrimaryKey?: unknown
) => unknown;

function btreeEncoder(index: IndexSpec): Btree {
  const encode = createIndexEncoder(index) as unknown as (
    values: readonly unknown[],
    txId: number | bigint,
    changeOrdinal: number
  ) => readonly ['ALL', Buffer];
  return (values, txId, changeOrdinal) =>
    encode(values, txId, changeOrdinal)[1];
}

function hashEncoder(index: IndexSpec): Hash {
  const encode = createIndexEncoder(index) as unknown as (
    values: readonly unknown[],
    txId: number | bigint,
    changeOrdinal: number,
    encodedPrimaryKey?: unknown
  ) => readonly [unknown, unknown];
  return (values, pk) => encode(values, 0, 0, pk)[0];
}

const NULLABLE_INT: Column = { mysqlType: 'INT', nullable: true };
const INT: Column = { mysqlType: 'INT' };

function spec(
  indexType: 'BTREE' | 'HASH',
  columns: readonly Column[]
): IndexSpec {
  return { indexType, unique: true, columns } as unknown as IndexSpec;
}

function btree(...columns: Column[]): Btree {
  return btreeEncoder(spec('BTREE', columns));
}

function hash(...columns: Column[]): Hash {
  return hashEncoder(spec('HASH', columns));
}

function hashBuffer(
  encode: Hash,
  values: readonly unknown[],
  pk?: unknown
): Buffer {
  const out = encode(values, pk);
  if (!Buffer.isBuffer(out)) {
    throw new TypeError('expected a Buffer result');
  }
  return out;
}

function ordered(
  encode: Btree,
  rows: readonly (readonly [string, readonly unknown[]])[],
  relation: '<' | '=' = '<'
): void {
  expectAscending(
    rows.map(([id, values]) => [id, encode(values, 1, 0)] as const),
    relation
  );
}

function lcg(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

describe('public API selection table', () => {
  it('returns bigint for BIGINT, SERIAL and BIT(54-64), and holds the type at the extremes', () => {
    const signed = hash({ mysqlType: 'BIGINT' });
    for (const v of [-(2n ** 63n), -1n, 0n, 2n ** 63n - 1n]) {
      expect(signed([v])).to.equal(v);
    }
    const unsigned = hash({ mysqlType: 'BIGINT', unsigned: true });
    for (const v of [0n, 1n, 2n ** 64n - 1n]) {
      expect(unsigned([v])).to.equal(v);
    }
    const serial = hash({ mysqlType: 'SERIAL' });
    expect(serial([2n ** 64n - 1n])).to.equal(2n ** 64n - 1n);
    for (const length of [54, 57, 64]) {
      const encode = hash({ mysqlType: 'BIT', length });
      expect(encode([0n])).to.be.a('bigint');
      expect(encode([2n ** BigInt(length) - 1n])).to.be.a('bigint');
    }
  });

  it('returns number for smaller integers, BIT(1-53), FLOAT and DOUBLE', () => {
    expect(hash({ mysqlType: 'SMALLINT' })([-5])).to.equal(-5);
    expect(hash({ mysqlType: 'INT' })([-5])).to.equal(-5);
    expect(
      hash({ mysqlType: 'BIT', length: 53 })([Number.MAX_SAFE_INTEGER])
    ).to.equal(Number.MAX_SAFE_INTEGER);
    expect(hash({ mysqlType: 'FLOAT' })([0.1])).to.equal(Math.fround(0.1));
    expect(hash({ mysqlType: 'DOUBLE' })([0.1])).to.equal(0.1);
  });

  it('returns number for DECIMAL at precision 15 and Buffer at 16 and above', () => {
    const small = hash({ mysqlType: 'DECIMAL', precision: 15, scale: 2 });
    expect(small([1.5])).to.equal(1.5);
    expect(small([-1.5])).to.equal(-1.5);
    expect(small([0])).to.equal(0);
    for (const precision of [16, 38, 39, 65]) {
      const encode = hash({ mysqlType: 'DECIMAL', precision, scale: 2 });
      for (const v of [150n, -150n, 0n]) {
        expect(Buffer.isBuffer(encode([v]))).to.equal(true);
      }
    }
  });

  it('keeps wide DECIMAL hash output inside the reported maximum', () => {
    for (const column of [
      { mysqlType: 'DECIMAL', precision: 16, scale: 2 },
      { mysqlType: 'DECIMAL', precision: 38, scale: 0 },
      { mysqlType: 'DECIMAL', precision: 39, scale: 0 },
      { mysqlType: 'DECIMAL', precision: 65, scale: 30 },
    ]) {
      const index = spec('HASH', [column]);
      const encode = hashEncoder(index);
      const out = hashBuffer(encode, [0n]);
      expect(out.length).to.be.at.most(getMaxIndexBytes(index));
    }
  });

  it('returns a string under the ascii threshold and a Buffer at it', () => {
    const under = hash({
      mysqlType: 'VARCHAR',
      collation: 'ascii_bin',
      length: 31,
    });
    expect(under(['a'.repeat(31)])).to.be.a('string');
    const at = hash({
      mysqlType: 'VARCHAR',
      collation: 'ascii_bin',
      length: 32,
    });
    expect(hashBuffer(at, ['a'.repeat(31)]).length).to.equal(32);
    expect(hashBuffer(at, ['a'.repeat(32)]).length).to.equal(32);
  });

  it('returns a string under the utf8mb4 threshold and a Buffer at it', () => {
    const under = hash({
      mysqlType: 'TEXT',
      collation: 'utf8mb4_0900_ai_ci',
      length: 7,
    });
    expect(under(['é'.repeat(7)])).to.be.a('string');
    const at = hash({
      mysqlType: 'TEXT',
      collation: 'utf8mb4_0900_ai_ci',
      length: 8,
    });
    expect(hashBuffer(at, ['é'.repeat(8)]).length).to.equal(32);
  });

  it('returns the stored bytes for a direct binary of 2048 and a digest at 2049', () => {
    const direct = hash({ mysqlType: 'VARBINARY', length: 2048 });
    const input = Buffer.alloc(2048, 7);
    expect(hashBuffer(direct, [input]).equals(input)).to.equal(true);
    const digest = hash({ mysqlType: 'VARBINARY', length: 2049 });
    expect(hashBuffer(digest, [Buffer.alloc(2048, 7)]).length).to.equal(32);
    expect(hashBuffer(digest, [Buffer.alloc(2049, 7)]).length).to.equal(32);
  });

  it('returns a 32-byte digest for composite, nullable and temporal definitions', () => {
    const composite = hash(INT, INT);
    expect(hashBuffer(composite, [1, 2]).length).to.equal(32);
    const nullable = hash(NULLABLE_INT);
    expect(hashBuffer(nullable, [1], 10).length).to.equal(32);
    const temporal = hash({ mysqlType: 'DATETIME' });
    expect(hashBuffer(temporal, [0n]).length).to.equal(32);
  });

  it('keeps the JS result type constant across row lengths for one definition', () => {
    const encode = hash({
      mysqlType: 'VARCHAR',
      collation: 'ascii_bin',
      length: 5,
    });
    for (const v of ['', 'a', 'abcde']) {
      expect(encode([v])).to.be.a('string');
    }
    const digest = hash({ mysqlType: 'VARBINARY', length: 2049 });
    for (const n of [0, 1, 2049]) {
      expect(hashBuffer(digest, [Buffer.alloc(n, 3)]).length).to.equal(32);
    }
  });
});

describe('public API hash result sizes', () => {
  it('bounds each direct string by the maximum canonical byte count', () => {
    const index = spec('HASH', [
      { mysqlType: 'VARCHAR', collation: 'utf8mb4_0900_bin', length: 7 },
    ]);
    const encode = hashEncoder(index);
    const out = encode(['aé漢𝄞xyz']);
    expect(out).to.be.a('string');
    expect(Buffer.byteLength(out as string, 'utf8')).to.be.at.most(
      getMaxIndexBytes(index)
    );
  });
});

describe('public API BTREE extrema', () => {
  it('orders signed and unsigned BIGINT extrema as a single column', () => {
    const signed = btree({ mysqlType: 'BIGINT' });
    ordered(signed, [
      ['min', [1000000n]],
      ['min+1', [1000001n]],
      ['mid', [1700000000000000n]],
      ['max', [2147483647999999n]],
    ]);
    const unsigned = btree({ mysqlType: 'BIGINT', unsigned: true });
    ordered(unsigned, [
      ['0', [0n]],
      ['1', [1n]],
      ['max', [2n ** 64n - 1n]],
    ]);
  });

  it('orders signed and unsigned BIGINT extrema in a compound key', () => {
    const compound = btree(
      { mysqlType: 'BIGINT' },
      { mysqlType: 'BIGINT', unsigned: true }
    );
    ordered(compound, [
      ['min,0', [-(2n ** 63n), 0n]],
      ['min,max', [-(2n ** 63n), 2n ** 64n - 1n]],
      ['-1,0', [-1n, 0n]],
      ['0,0', [0n, 0n]],
      ['max,0', [2n ** 63n - 1n, 0n]],
      ['max,max', [2n ** 63n - 1n, 2n ** 64n - 1n]],
    ]);
  });

  it('orders BIGINT extrema in a nullable column with NULL first', () => {
    const nullable = btree({ mysqlType: 'BIGINT', nullable: true });
    ordered(nullable, [
      ['null', [null]],
      ['min', [1000000n]],
      ['min+1', [1000001n]],
      ['mid', [1700000000000000n]],
      ['max', [2147483647999999n]],
    ]);
  });

  it('orders BIGINT extrema with NULL first and last in a composite', () => {
    const first = btree(
      { mysqlType: 'BIGINT', nullable: true },
      { mysqlType: 'BIGINT', unsigned: true, nullable: true }
    );
    ordered(first, [
      ['null,null', [null, null]],
      ['null,max', [null, 2n ** 64n - 1n]],
      ['min,null', [-(2n ** 63n), null]],
      ['min,0', [-(2n ** 63n), 0n]],
      ['max,null', [2n ** 63n - 1n, null]],
    ]);
  });

  it('distinguishes BIT widths 53, 54, 57 and 64 at their extremes', () => {
    for (const length of [53, 54, 57, 64]) {
      const max = 2n ** BigInt(length) - 1n;
      const encode = btree({ mysqlType: 'BIT', length });
      if (length === 53) {
        ordered(encode, [
          ['0', [0]],
          ['1', [1]],
          ['max', [Number.MAX_SAFE_INTEGER]],
        ]);
      } else {
        ordered(encode, [
          ['0', [0n]],
          ['1', [1n]],
          ['max', [max]],
        ]);
      }
    }
  });

  it('orders BOOL values -1, 0, 1 and 2 as distinct ascending keys', () => {
    const bool = btree({ mysqlType: 'BOOL' });
    ordered(bool, [
      ['-1', [-1]],
      ['0', [0]],
      ['1', [1]],
      ['2', [2]],
    ]);
  });

  it('orders DECIMAL values at precision 15 as doubles and adjacent large magnitudes', () => {
    const p15 = btree({ mysqlType: 'DECIMAL', precision: 15, scale: 2 });
    ordered(p15, [
      ['-max', [-9999999999999.99]],
      ['-max+1', [-9999999999999.98]],
      ['0', [0]],
      ['max-1', [9999999999999.98]],
      ['max', [9999999999999.99]],
    ]);
    const integral = btree({ mysqlType: 'DECIMAL', precision: 15, scale: 0 });
    ordered(integral, [
      ['-max', [-999999999999999]],
      ['-max+1', [-999999999999998]],
      ['max-1', [999999999999998]],
      ['max', [999999999999999]],
    ]);
  });

  it('orders DECIMAL values at precisions 16, 38, 39 and 65 on the wide path', () => {
    for (const precision of [16, 38, 39, 65]) {
      const max = 10n ** BigInt(precision) - 1n;
      const encode = btree({ mysqlType: 'DECIMAL', precision, scale: 0 });
      ordered(encode, [
        ['-max', [-max]],
        ['-max+1', [-max + 1n]],
        ['-1', [-1n]],
        ['0', [0n]],
        ['1', [1n]],
        ['max-1', [max - 1n]],
        ['max', [max]],
      ]);
    }
  });

  it('orders composite DECIMAL values with NULL first', () => {
    const max = 10n ** 16n - 1n;
    const encode = btree(
      { mysqlType: 'DECIMAL', precision: 15, scale: 2, nullable: true },
      { mysqlType: 'DECIMAL', precision: 16, scale: 2, nullable: true }
    );
    ordered(encode, [
      ['null,null', [null, null]],
      ['null,-max', [null, -max]],
      ['-1,-max', [-1, -max]],
      ['0,-max', [0, -max]],
      ['0,0', [0, 0n]],
      ['0,max', [0, max]],
      ['1,-max', [1, -max]],
    ]);
  });

  it('gives identical keys for signed zero and identical spellings', () => {
    const small = btree({ mysqlType: 'DECIMAL', precision: 15, scale: 2 });
    expect(small([-0], 1, 0).equals(small([0], 1, 0))).to.equal(true);
    expect(small([0.1], 1, 0).equals(small([0.1], 1, 0))).to.equal(true);
    const wide = btree({ mysqlType: 'DECIMAL', precision: 16, scale: 4 });
    expect(wide([15000n], 1, 0).equals(wide([15000n], 1, 0))).to.equal(true);
    const double = btree({ mysqlType: 'DOUBLE' });
    expect(double([-0], 1, 0).equals(double([0], 1, 0))).to.equal(true);
  });

  it('orders negative floats and both zeros as ascending', () => {
    const encode = btree({ mysqlType: 'DOUBLE' });
    ordered(encode, [
      ['-1e300', [-1e300]],
      ['-1.5', [-1.5]],
      ['-min', [-Number.MIN_VALUE]],
      ['zero', [0]],
      ['min', [Number.MIN_VALUE]],
      ['max', [Number.MAX_VALUE]],
    ]);
  });

  it('orders TIME and TIMESTAMP endpoints', () => {
    const time = btree({ mysqlType: 'TIME' });
    ordered(time, [
      ['-max', [-3020399000000]],
      ['-1', [-1]],
      ['0', [0]],
      ['max', [3020399000000]],
    ]);
    const timestamp = btree({ mysqlType: 'TIMESTAMP' });
    ordered(timestamp, [
      ['min', [1000000n]],
      ['min+1', [1000001n]],
      ['mid', [1700000000000000n]],
      ['max', [2147483647999999n]],
    ]);
  });

  it('orders the ASCII case and trailing-space rules', () => {
    const bin = btree({
      mysqlType: 'VARCHAR',
      collation: 'ascii_bin',
      length: 8,
    });
    ordered(bin, [
      ['empty', ['']],
      ['Z', ['Z']],
      ['a', ['a']],
      ['a space', ['a ']],
      ['aa', ['aa']],
    ]);
    const folded = btree({
      mysqlType: 'VARCHAR',
      collation: 'ascii_general_ci',
      length: 8,
    });
    ordered(
      folded,
      [
        ['A', ['A']],
        ['a', ['a']],
      ],
      '='
    );
  });

  it('gives equal keys for case and accent variants under folding collations', () => {
    const ai = btree({
      mysqlType: 'VARCHAR',
      collation: 'utf8mb4_0900_ai_ci',
      length: 8,
    });
    ordered(
      ai,
      [
        ['a', ['a']],
        ['á', ['á']],
      ],
      '='
    );
    const as = btree({
      mysqlType: 'VARCHAR',
      collation: 'utf8mb4_0900_as_ci',
      length: 8,
    });
    ordered(
      as,
      [
        ['á', ['á']],
        ['Á', ['Á']],
      ],
      '='
    );
    ordered(as, [
      ['a', ['a']],
      ['á', ['á']],
    ]);
  });

  it('orders binary values with embedded zeros and prefixes', () => {
    const encode = btree({ mysqlType: 'VARBINARY', length: 4 });
    ordered(encode, [
      ['empty', [Buffer.alloc(0)]],
      ['00', [Buffer.from([0])]],
      ['0000', [Buffer.from([0, 0])]],
      ['01', [Buffer.from([1])]],
      ['0100', [Buffer.from([1, 0])]],
    ]);
  });

  it('orders character and binary components in composite keys', () => {
    const encode = btree(
      {
        mysqlType: 'VARCHAR',
        collation: 'ascii_bin',
        length: 4,
        nullable: true,
      },
      { mysqlType: 'VARBINARY', length: 4, nullable: true }
    );
    ordered(encode, [
      ['null,null', [null, null]],
      ['null,01', [null, Buffer.from([1])]],
      ['a,null', ['a', null]],
      ['a,00', ['a', Buffer.from([0])]],
      ['b,null', ['b', null]],
    ]);
  });

  it('orders nullable columns in first and last positions', () => {
    const first = btree(NULLABLE_INT, INT);
    ordered(first, [
      ['null,0', [null, 0]],
      ['null,max', [null, 2 ** 31 - 1]],
      ['min,0', [-(2 ** 31), 0]],
      ['0,0', [0, 0]],
    ]);
    const last = btree(INT, NULLABLE_INT);
    ordered(last, [
      ['0,null', [0, null]],
      ['0,min', [0, -(2 ** 31)]],
      ['0,0', [0, 0]],
      ['1,null', [1, null]],
    ]);
  });
});

describe('public API HASH primary key and framing', () => {
  it('feeds the encoded primary key once for a tuple with several NULLs', () => {
    const encode = hash(NULLABLE_INT, NULLABLE_INT);
    const p = Buffer.from([1]);
    const q = Buffer.from([2]);
    const a = hashBuffer(encode, [null, null], p);
    expect(a.equals(hashBuffer(encode, [null, null], q))).to.equal(false);
    expect(
      a.equals(hashBuffer(encode, [null, null], Buffer.from([1])))
    ).to.equal(true);
  });

  it('distinguishes a bigint primary key extreme and treats the bigint modulo 2^64', () => {
    const encode = hash(NULLABLE_INT);
    const max = hashBuffer(encode, [null], 2n ** 64n - 1n);
    expect(max.equals(hashBuffer(encode, [null], -(2n ** 63n)))).to.equal(
      false
    );
    expect(max.equals(hashBuffer(encode, [null], 0n))).to.equal(false);
    expect(max.equals(hashBuffer(encode, [null], -1n))).to.equal(true);
  });

  it('ignores the primary key for an all-non-NULL tuple', () => {
    const encode = hash(NULLABLE_INT, INT);
    expect(
      hashBuffer(encode, [1, 2], 10).equals(hashBuffer(encode, [1, 2], 11))
    ).to.equal(true);
  });

  it('uses the encoded primary key on a nullable first and last column', () => {
    const first = hash(NULLABLE_INT, INT);
    const last = hash(INT, NULLABLE_INT);
    expect(
      hashBuffer(first, [null, 2], 1).equals(hashBuffer(first, [null, 2], 2))
    ).to.equal(false);
    expect(
      hashBuffer(last, [2, null], 1).equals(hashBuffer(last, [2, null], 2))
    ).to.equal(false);
  });

  it('keeps variable-length splits and trailing spaces distinct', () => {
    const encode = hash(
      { mysqlType: 'VARCHAR', collation: 'ascii_bin', length: 10 },
      { mysqlType: 'VARCHAR', collation: 'ascii_bin', length: 10 }
    );
    expect(
      hashBuffer(encode, ['ab', 'c']).equals(hashBuffer(encode, ['a', 'bc']))
    ).to.equal(false);
    const plain = hash(
      { mysqlType: 'VARCHAR', collation: 'ascii_bin', length: 40 },
      INT
    );
    expect(
      hashBuffer(plain, ['a', 1]).equals(hashBuffer(plain, ['a ', 1]))
    ).to.equal(false);
  });

  it('gives equal digests for accent and case variants under a folding collation', () => {
    const encode = hash(
      { mysqlType: 'VARCHAR', collation: 'utf8mb4_0900_ai_ci', length: 20 },
      INT
    );
    expect(
      hashBuffer(encode, ['Á', 1]).equals(hashBuffer(encode, ['a', 1]))
    ).to.equal(true);
  });
});

describe('public API non-unique HASH encoder', () => {
  const nonUnique = (columns: readonly Column[]): IndexSpec =>
    ({ indexType: 'HASH', unique: false, columns }) as unknown as IndexSpec;

  type NonUniqueHash = (
    values: readonly unknown[],
    txId: number | bigint,
    changeOrdinal: number,
    encodedPrimaryKey?: unknown
  ) => readonly [unknown, Buffer];

  it('returns the same key as the unique encoder for the same values', () => {
    const columns: Column[] = [{ mysqlType: 'INT' }, { mysqlType: 'DOUBLE' }];
    const unique = hashEncoder(spec('HASH', columns));
    const encode = createIndexEncoder(
      nonUnique(columns)
    ) as unknown as NonUniqueHash;
    const [key, indexTxId] = encode([7, 0.5], 42, 0);
    expect(key).to.deep.equal(unique([7, 0.5]));
    expect(indexTxId).to.be.instanceOf(Buffer);
  });

  it('gives equal index transaction IDs for equal inputs and distinct ones otherwise', () => {
    const encode = createIndexEncoder(
      nonUnique([INT])
    ) as unknown as NonUniqueHash;
    expect(encode([1], 42, 0)[1].equals(encode([2], 42, 0)[1])).to.equal(true);
    expect(encode([1], 42, 0)[1].equals(encode([1], 42, 1)[1])).to.equal(false);
    expect(encode([1], 42, 0)[1].equals(encode([1], 43, 0)[1])).to.equal(false);
  });

  it('orders index transaction IDs by transaction ID then change ordinal', () => {
    const encode = createIndexEncoder(
      nonUnique([INT])
    ) as unknown as NonUniqueHash;
    const rows: [string, Buffer][] = [
      ['1/0', encode([1], 1, 0)[1]],
      ['1/1', encode([1], 1, 1)[1]],
      ['1/4294967295', encode([1], 1, 4294967295)[1]],
      ['2/0', encode([1], 2, 0)[1]],
      ['256/0', encode([1], 256, 0)[1]],
      ['2^32/0', encode([1], 2 ** 32, 0)[1]],
      ['2^64-1/0', encode([1], 2n ** 64n - 1n, 0)[1]],
    ];
    expectAscending(rows, '<');
  });

  it('takes the encoded primary key when a column is nullable', () => {
    const encode = createIndexEncoder(
      nonUnique([NULLABLE_INT])
    ) as unknown as NonUniqueHash;
    const unique = hashEncoder(spec('HASH', [NULLABLE_INT]));
    const [key, indexTxId] = encode([null], 9, 3, Buffer.from([1]));
    expect(key).to.deep.equal(unique([null], Buffer.from([1])));
    expect(indexTxId.length).to.equal(12);
    const [other] = encode([null], 9, 3, Buffer.from([2]));
    expect(other).to.not.deep.equal(key);
  });
});

describe('public API construction errors', () => {
  it('rejects malformed specs at construction and in sizing', () => {
    const malformed: IndexSpec[] = [
      spec('BTREE', []),
      spec('HASH', []),
      spec('BTREE', [{ mysqlType: 'JSON' }]),
      spec('BTREE', [{ mysqlType: 'VARCHAR', length: 4 }]),
      spec('HASH', [{ mysqlType: 'BIT', length: 0 }]),
      spec('HASH', [{ mysqlType: 'DECIMAL', precision: 10, scale: 11 }]),
    ];
    for (const malformedSpec of malformed) {
      expect(() => createIndexEncoder(malformedSpec)).to.throw();
      expect(() => getMaxIndexBytes(malformedSpec)).to.throw();
    }
  });

  it('constructs no encoder for an oversized BTREE definition and still reports its size', () => {
    const oversized = spec('BTREE', [{ mysqlType: 'VARBINARY', length: 5000 }]);
    expect(() => createIndexEncoder(oversized)).to.throw(RangeError);
    expect(getMaxIndexBytes(oversized)).to.be.above(1024);
  });
});

describe('public API ownership and state', () => {
  it('does not change an existing encoder after the source spec is mutated', () => {
    const columns: Column[] = [
      {
        mysqlType: 'VARCHAR',
        collation: 'ascii_bin',
        length: 10,
        nullable: true,
      },
      { mysqlType: 'INT' },
    ];
    const source = spec('BTREE', columns);
    const encode = btreeEncoder(source);
    const before = [encode(['ab', 1], 7, 3), encode([null, 1], 7, 4)];
    const first = columns[0];
    if (first === undefined) {
      throw new Error('missing column');
    }
    first.mysqlType = 'BIGINT';
    first.length = 999;
    first.nullable = false;
    columns.splice(1);
    const after = [encode(['ab', 1], 7, 3), encode([null, 1], 7, 4)];
    expect(after[0]?.equals(before[0] as Buffer)).to.equal(true);
    expect(after[1]?.equals(before[1] as Buffer)).to.equal(true);
  });

  it('keeps two interleaved encoders independent', () => {
    const numeric = btree({ mysqlType: 'INT' });
    const text = btree({
      mysqlType: 'VARCHAR',
      collation: 'utf8mb4_0900_bin',
      length: 20,
    });
    const hashNumeric = hash(NULLABLE_INT, { mysqlType: 'DOUBLE' });
    const expectedNumeric: Buffer[] = [];
    const expectedText: Buffer[] = [];
    const expectedHash: Buffer[] = [];
    for (let i = 0; i < 50; i++) {
      expectedNumeric.push(numeric([i - 25], 1, i));
      expectedText.push(text([`v${String(i)}`], 1, i));
      expectedHash.push(hashBuffer(hashNumeric, [i, i / 3], i));
    }
    for (let i = 0; i < 50; i++) {
      expect(
        numeric([i - 25], 1, i).equals(expectedNumeric[i] as Buffer)
      ).to.equal(true);
      expect(
        text([`v${String(i)}`], 1, i).equals(expectedText[i] as Buffer)
      ).to.equal(true);
      expect(
        hashBuffer(hashNumeric, [i, i / 3], i).equals(expectedHash[i] as Buffer)
      ).to.equal(true);
    }
  });

  it('keeps earlier keys unchanged across thousands of calls with alternating row lengths', () => {
    const encode = btree({
      mysqlType: 'VARCHAR',
      collation: 'ascii_bin',
      length: 60,
    });
    const keys: Buffer[] = [];
    for (let i = 0; i < 3000; i++) {
      const text = i % 2 === 0 ? 'x' : 'y'.repeat(60);
      keys.push(encode([text], 1, i));
    }
    const snapshot = keys.map((key) => Buffer.from(key));
    for (let i = 0; i < 3000; i++) {
      encode(['z'.repeat(i % 60)], 2, i);
    }
    for (let i = 0; i < keys.length; i++) {
      expect((keys[i] as Buffer).equals(snapshot[i] as Buffer)).to.equal(true);
    }
  });

  it('does not change a saved direct binary key when the input is mutated', () => {
    const encode = btree({ mysqlType: 'VARBINARY', length: 8 });
    const input = Buffer.from([1, 2, 3, 4]);
    const saved = encode([input], 1, 0);
    const copy = Buffer.from(saved);
    input.fill(0xff);
    expect(saved.equals(copy)).to.equal(true);
  });

  it('keeps earlier HASH results unchanged across calls', () => {
    const encode = hash(NULLABLE_INT, {
      mysqlType: 'VARCHAR',
      collation: 'ascii_bin',
      length: 40,
    });
    const saved: Buffer[] = [];
    for (let i = 0; i < 2000; i++) {
      saved.push(hashBuffer(encode, [i, 'v'.repeat(i % 40)]));
    }
    const snapshot = saved.map((key) => Buffer.from(key));
    for (let i = 0; i < 2000; i++) {
      hashBuffer(encode, [null, 'w'.repeat(i % 40)], i);
    }
    for (let i = 0; i < saved.length; i++) {
      expect((saved[i] as Buffer).equals(snapshot[i] as Buffer)).to.equal(true);
    }
  });
});

describe('public API seeded cross-check', () => {
  interface IntColumn {
    readonly mysqlType: 'TINYINT' | 'SMALLINT' | 'MEDIUMINT' | 'INT' | 'BIGINT';
    readonly width: number;
    readonly unsigned: boolean;
  }

  const INT_COLUMNS: readonly IntColumn[] = [
    { mysqlType: 'TINYINT', width: 1, unsigned: false },
    { mysqlType: 'SMALLINT', width: 2, unsigned: true },
    { mysqlType: 'MEDIUMINT', width: 3, unsigned: false },
    { mysqlType: 'INT', width: 4, unsigned: true },
    { mysqlType: 'BIGINT', width: 8, unsigned: false },
    { mysqlType: 'BIGINT', width: 8, unsigned: true },
  ];

  function referenceKey(
    columns: readonly IntColumn[],
    nullable: readonly boolean[],
    values: readonly (bigint | null)[],
    txId: bigint,
    ordinal: number
  ): Buffer {
    let hex = '';
    columns.forEach((column, i) => {
      const value = values[i];
      if (value === null || value === undefined) {
        hex += '00';
        return;
      }
      const bias = column.unsigned ? 0n : 2n ** BigInt(8 * column.width - 1);
      const encoded = (value + bias)
        .toString(16)
        .padStart(2 * column.width, '0');
      hex += (nullable[i] ? '01' : '') + encoded;
    });
    hex += txId.toString(16).padStart(16, '0');
    hex += ordinal.toString(16).padStart(8, '0');
    return Buffer.from(hex, 'hex');
  }

  function randomValue(column: IntColumn, next: () => number): bigint {
    const bits = 8 * column.width;
    const r =
      (BigInt(Math.floor(next() * 2 ** 32)) << 32n) |
      BigInt(Math.floor(next() * 2 ** 32));
    const extremes = column.unsigned
      ? [0n, 1n, 2n ** BigInt(bits) - 1n]
      : [-(2n ** BigInt(bits - 1)), -1n, 0n, 2n ** BigInt(bits - 1) - 1n];
    const pick = next();
    if (pick < 0.2) {
      const choice = extremes[Math.floor(next() * extremes.length)];
      return choice ?? 0n;
    }
    return column.unsigned ? BigInt.asUintN(bits, r) : BigInt.asIntN(bits, r);
  }

  for (const seed of [1, 7, 42, 2026, 90210]) {
    it(`agrees with an independent comparator for seed ${String(seed)}`, () => {
      const next = lcg(seed);
      const columnCount = 1 + Math.floor(next() * 3);
      const columns: IntColumn[] = [];
      const nullable: boolean[] = [];
      for (let i = 0; i < columnCount; i++) {
        const column = INT_COLUMNS[
          Math.floor(next() * INT_COLUMNS.length)
        ] as IntColumn;
        columns.push(column);
        nullable.push(next() < 0.4);
      }
      const indexSpec = spec(
        'BTREE',
        columns.map((column, i) => ({
          mysqlType: column.mysqlType,
          unsigned: column.unsigned || undefined,
          nullable: nullable[i],
        }))
      );
      const encode = btreeEncoder(indexSpec);
      const max = getMaxIndexBytes(indexSpec);
      const items: { id: string; oracle: Buffer; ours: Buffer }[] = [];
      for (let row = 0; row < 150; row++) {
        const values: (bigint | null)[] = columns.map((column, i) => {
          if (nullable[i] && next() < 0.2) {
            return null;
          }
          return randomValue(column, next);
        });
        const ours = encode(
          values.map((v, i) => {
            if (v === null) return null;
            return columns[i]?.mysqlType === 'BIGINT' ? v : Number(v);
          }),
          BigInt(row) + 1n,
          row
        );
        expect(ours.length).to.be.at.most(max);
        items.push({
          id: `seed ${String(seed)} row ${String(row)}`,
          oracle: referenceKey(
            columns,
            nullable,
            values,
            BigInt(row) + 1n,
            row
          ),
          ours,
        });
      }
      expectSameOrder(items);
    });
  }
});

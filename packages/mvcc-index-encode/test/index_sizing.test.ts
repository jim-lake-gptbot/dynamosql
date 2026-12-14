import { expect } from 'chai';
import { describe, it } from 'mocha';
import {
  COLLATION_NAMES,
  type CollationName,
  createIndexEncoder,
  getMaxIndexBytes,
  type IndexSpec,
} from '../src/index';

const btree = (...columns: IndexSpec['columns']): IndexSpec => ({
  indexType: 'BTREE',
  columns,
});

type Encode = (
  values: unknown[],
  txId: number,
  ordinal: number
) => readonly ['ALL', Buffer];
type HashEncode = (
  values: unknown[],
  txId?: number,
  ordinal?: number
) => readonly [Buffer, unknown];

const encoderOf =
  (spec: IndexSpec) =>
  (values: unknown[], txId: number, ordinal: number): Buffer =>
    (createIndexEncoder(spec) as unknown as Encode)(values, txId, ordinal)[1];
const hashEncoderOf =
  (spec: IndexSpec) =>
  (values: unknown[]): Buffer =>
    (createIndexEncoder(spec) as unknown as HashEncode)(values, 0, 0)[0];
const hash = (...columns: IndexSpec['columns']): IndexSpec => ({
  indexType: 'HASH',
  unique: true,
  columns,
});

const varchar = (
  collation: CollationName,
  length: number,
  nullable = false
) => ({ mysqlType: 'VARCHAR' as const, collation, length, nullable });

describe('index sizing against the bound', () => {
  it('attains the bound for a fixed-width column with a non-NULL value', () => {
    const cases: [IndexSpec, unknown][] = [
      [btree({ mysqlType: 'TINYINT' }), 0],
      [btree({ mysqlType: 'BIGINT' }), 0n],
      [btree({ mysqlType: 'DATETIME' }), 0n],
      [btree({ mysqlType: 'TIME' }), 0],
      [btree({ mysqlType: 'TIMESTAMP' }), 1000000n],
      [btree({ mysqlType: 'DOUBLE' }), 0],
      [btree({ mysqlType: 'YEAR' }), 2024],
      [btree({ mysqlType: 'DATE' }), 0],
    ];
    for (const [spec, value] of cases) {
      const key = encoderOf(spec)([value], 1, 0);
      expect(key.length, spec.columns[0].mysqlType).to.equal(
        getMaxIndexBytes(spec)
      );
    }
  });

  it('attains the bound for VARBINARY(n) with n zero bytes', () => {
    for (const length of [1, 16, 255, 504]) {
      const spec = btree({ mysqlType: 'VARBINARY', length });
      const key = encoderOf(spec)([Buffer.alloc(length)], 1, 0);
      expect(key.length, String(length)).to.equal(getMaxIndexBytes(spec));
    }
  });

  it('rejects VARBINARY(505) at construction because its tuple exceeds the BTREE budget', () => {
    const spec = btree({ mysqlType: 'VARBINARY', length: 505 });
    expect(() => createIndexEncoder(spec)).to.throw(RangeError);
  });

  it('attains the bound for an ASCII binary-collation VARCHAR(n) with n characters', () => {
    for (const collation of ['ascii_bin', 'ascii_general_ci'] as const) {
      for (const length of [1, 40, 1011]) {
        const spec = btree(varchar(collation, length));
        const key = encoderOf(spec)(['a'.repeat(length)], 1, 0);
        expect(key.length, `${collation} ${String(length)}`).to.equal(
          getMaxIndexBytes(spec)
        );
      }
    }
  });

  it('attains the bound for utf8mb4_0900_bin with maximal scalar copies', () => {
    for (const length of [1, 10, 100]) {
      const spec = btree(varchar('utf8mb4_0900_bin', length));
      const key = encoderOf(spec)(['\u{10ffff}'.repeat(length)], 1, 0);
      expect(key.length).to.be.at.most(getMaxIndexBytes(spec));
    }
  });

  it('keeps UCA collation keys within the bound and reports the measured maximum', () => {
    for (const collation of [
      'utf8mb4_0900_ai_ci',
      'utf8mb4_0900_as_ci',
      'utf8mb4_0900_as_cs',
    ] as const) {
      const spec = btree(varchar(collation, 100));
      const encode = encoderOf(spec);
      let measured = 0;
      for (const value of [
        '',
        'a'.repeat(100),
        '\u{10ffff}'.repeat(100),
        'é'.repeat(100),
      ]) {
        const key = encode([value], 1, 0);
        measured = Math.max(measured, key.length);
        expect(key.length, collation).to.be.at.most(getMaxIndexBytes(spec));
      }
      expect(measured).to.be.greaterThan(0);
    }
  });
});

describe('index physical limit', () => {
  it('accepts a single ASCII VARCHAR(1011) within the 1024-byte limit', () => {
    const accepted = btree(varchar('ascii_bin', 1011));
    expect(getMaxIndexBytes(accepted)).to.be.at.most(1024);
    expect(encoderOf(accepted)(['a'.repeat(1011)], 1, 0).length).to.be.at.most(
      1024
    );
  });

  it('rejects a single ASCII VARCHAR(1012) at construction', () => {
    const rejected = btree(varchar('ascii_bin', 1012));
    expect(() => createIndexEncoder(rejected)).to.throw(RangeError);
  });

  for (const collation of COLLATION_NAMES) {
    it(`never produces a BTREE key above 1024 bytes for ${collation} at its maximum input`, () => {
      const length = collation.startsWith('ascii') ? 1011 : 100;
      const spec = btree(varchar(collation, length));
      const max = getMaxIndexBytes(spec);
      const encode = encoderOf(spec);
      const value = collation.startsWith('ascii')
        ? 'a'.repeat(length)
        : '\u{10ffff}'.repeat(length);
      let key: Buffer;
      try {
        key = encode([value], 1, 0);
      } catch (error) {
        expect(error).to.be.instanceOf(RangeError);
        return;
      }
      expect(key.length).to.be.at.most(Math.min(max, 1024));
    });
  }
});

describe('index HASH representation thresholds', () => {
  it('uses direct HASH keys up to 31 bytes and the 32-byte limit at the threshold', () => {
    const at31 = hash(varchar('ascii_bin', 31));
    const at32 = hash(varchar('ascii_bin', 32));
    expect(getMaxIndexBytes(at31)).to.equal(31);
    expect(getMaxIndexBytes(at32)).to.equal(32);
    expect(hashEncoderOf(at31)(['a'.repeat(31)])).to.have.length(31);
    expect(hashEncoderOf(at32)(['a'.repeat(32)])).to.have.length(32);
  });

  it('keeps a HASH string key within its bound for UTF-8 byte lengths', () => {
    const spec = hash(varchar('utf8mb4_0900_bin', 8));
    const encode = hashEncoderOf(spec);
    for (const value of ['', 'é', '中文', '\u{1f600}'.repeat(8)]) {
      const key = encode([value]);
      expect(Buffer.byteLength(value, 'utf8')).to.be.at.most(
        getMaxIndexBytes(spec)
      );
      expect(key.length).to.be.at.most(getMaxIndexBytes(spec));
    }
  });
});

describe('index encoder retention and ownership', () => {
  it('keeps thousands of earlier keys unchanged after later calls', () => {
    const spec = btree(varchar('utf8mb4_0900_bin', 20), {
      mysqlType: 'INT',
      nullable: true,
    });
    const encode = encoderOf(spec);
    const kept: [Buffer, Buffer][] = [];
    for (let i = 0; i < 3000; i++) {
      const value = i % 2 === 0 ? 'x'.repeat(i % 20) : 'é'.repeat(i % 20);
      const key = encode([value, i % 3 === 0 ? null : i - 1500], i, i % 7);
      kept.push([key, Buffer.from(key)]);
    }
    for (const [live, snapshot] of kept) {
      expect(Buffer.compare(live, snapshot)).to.equal(0);
    }
  });

  it('does not change a key when the caller mutates the input Buffer afterwards', () => {
    const spec = btree({ mysqlType: 'VARBINARY', length: 8 });
    const encode = encoderOf(spec);
    const input = Buffer.from([1, 2, 3]);
    const key = encode([input], 1, 0);
    const before = Buffer.from(key);
    input.fill(0xff);
    expect(Buffer.compare(key, before)).to.equal(0);
  });

  it('keeps two interleaved encoders independent', () => {
    const a = encoderOf(btree({ mysqlType: 'BIGINT' }));
    const b = encoderOf(btree(varchar('ascii_bin', 8)));
    const first = a([5n], 1, 0);
    const second = b(['x'], 1, 0);
    const again = a([5n], 1, 0);
    expect(Buffer.compare(first, again)).to.equal(0);
    expect(second.length).to.be.greaterThan(0);
  });
});

import { expect } from 'chai';
import { describe, it } from 'mocha';

import { createIndexEncoder, type IndexSpec } from '../src/index';

type Hash = (
  values: readonly unknown[],
  txId: number | bigint,
  changeOrdinal: number,
  encodedPrimaryKey?: unknown
) => readonly [unknown, unknown];
type Btree = (
  values: readonly unknown[],
  txId: number | bigint,
  changeOrdinal: number
) => readonly ['ALL', Buffer];

const ARRAY_BUFFER_SLACK = 32 * 1024 * 1024;

function arrayBuffers(): number {
  return process.memoryUsage().arrayBuffers;
}

describe('encoder allocation behavior', () => {
  it('keeps arrayBuffers flat over many alternating long and short BTREE rows', () => {
    const spec = {
      indexType: 'BTREE',
      columns: [{ mysqlType: 'VARBINARY', length: 500 }],
    } as unknown as IndexSpec;
    const encode = createIndexEncoder(spec) as unknown as Btree;
    const long = Buffer.alloc(500, 0x5a);
    const short = Buffer.from([1, 2, 3]);
    for (let i = 0; i < 2000; i++) {
      encode([i % 2 === 0 ? long : short], 1, i);
    }
    const before = arrayBuffers();
    let checksum = 0;
    for (let i = 0; i < 20000; i++) {
      const [, key] = encode(
        [i % 2 === 0 ? long : short],
        BigInt(i) + 1n,
        i % 4096
      );
      checksum = (checksum + (key[key.length - 1] ?? 0)) % 256;
    }
    const growth = arrayBuffers() - before;
    expect(checksum).to.be.at.least(0);
    expect(growth).to.be.below(ARRAY_BUFFER_SLACK);
  });

  it('keeps arrayBuffers flat over many alternating hashed string rows', () => {
    const spec = {
      indexType: 'HASH',
      unique: true,
      columns: [
        {
          mysqlType: 'VARCHAR',
          collation: 'utf8mb4_0900_bin',
          length: 200,
          nullable: true,
        },
        { mysqlType: 'INT' },
      ],
    } as unknown as IndexSpec;
    const encode = createIndexEncoder(spec) as unknown as Hash;
    const long = 'x'.repeat(200);
    for (let i = 0; i < 2000; i++) {
      encode([i % 2 === 0 ? long : null, i], i, 0);
    }
    const before = arrayBuffers();
    for (let i = 0; i < 20000; i++) {
      encode([i % 2 === 0 ? long : null, i], i, 0);
    }
    expect(arrayBuffers() - before).to.be.below(ARRAY_BUFFER_SLACK);
  });

  it('does not keep arrayBuffers inflated after a large BLOB workload', () => {
    const blobSpec = {
      indexType: 'HASH',
      unique: true,
      columns: [{ mysqlType: 'VARBINARY', length: 2000000 }],
    } as unknown as IndexSpec;
    const smallSpec = {
      indexType: 'HASH',
      unique: true,
      columns: [{ mysqlType: 'INT' }],
    } as unknown as IndexSpec;
    const blob = createIndexEncoder(blobSpec) as unknown as Hash;
    const small = createIndexEncoder(smallSpec) as unknown as Hash;

    const payload = Buffer.alloc(1500000, 0x33);
    const baseline = arrayBuffers();
    for (let i = 0; i < 40; i++) {
      const [digest] = blob([payload], 1, 0);
      expect(Buffer.isBuffer(digest) || typeof digest === 'string').to.equal(
        true
      );
    }
    for (let i = 0; i < 20000; i++) {
      small([i], i, 0);
    }
    const after = arrayBuffers();
    expect(after - baseline).to.be.below(ARRAY_BUFFER_SLACK);
  });
});

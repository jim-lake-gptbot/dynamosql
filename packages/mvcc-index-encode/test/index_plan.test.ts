import { expect } from 'chai';
import { describe, it } from 'mocha';

import { COLLATION_NAMES } from '../src/collations';
import type { IndexSpec } from '../src/index';
import { getMaxIndexBytes } from '../src/index';
import { planIndex } from '../src/index_plan';

const btree = (...columns: IndexSpec['columns']): IndexSpec => ({
  indexType: 'BTREE',
  columns,
});
const hash = (...columns: IndexSpec['columns']): IndexSpec => ({
  indexType: 'HASH',
  unique: true,
  columns,
});

function wideDecimalWidth(precision: number, signedHash: boolean): number {
  const digits = 10n ** BigInt(precision) - 1n;
  for (let width = 1; ; width++) {
    const range = 1n << BigInt(8 * width);
    if (signedHash ? digits < range / 2n : 2n * digits < range) {
      return width;
    }
  }
}

describe('index plan sizing', () => {
  it('sums BTREE marker and payload widths plus the suffix', () => {
    expect(
      getMaxIndexBytes(btree({ mysqlType: 'INT', nullable: true }))
    ).to.equal(17);
    expect(
      getMaxIndexBytes(btree({ mysqlType: 'BIGINT', unsigned: true }))
    ).to.equal(21);
    expect(getMaxIndexBytes(btree({ mysqlType: 'BOOL' }))).to.equal(14);
    expect(getMaxIndexBytes(btree({ mysqlType: 'MEDIUMINT' }))).to.equal(16);
    expect(getMaxIndexBytes(btree({ mysqlType: 'BIT', length: 9 }))).to.equal(
      15
    );
  });

  it('sizes BTREE DECIMAL by precision', () => {
    expect(
      getMaxIndexBytes(btree({ mysqlType: 'DECIMAL', precision: 15, scale: 2 }))
    ).to.equal(9 + 12);
    for (const precision of [16, 38, 39, 65]) {
      const width = wideDecimalWidth(precision, false);
      expect(
        getMaxIndexBytes(btree({ mysqlType: 'DECIMAL', precision, scale: 0 }))
      ).to.equal(1 + width + 12);
    }
  });

  it('sizes VARBINARY as 2n+3 plus the suffix', () => {
    for (const length of [0, 1, 100]) {
      expect(
        getMaxIndexBytes(btree({ mysqlType: 'VARBINARY', length }))
      ).to.equal(2 * length + 3 + 12);
    }
  });

  it('admits a single ASCII VARCHAR of 1011 characters', () => {
    expect(
      getMaxIndexBytes(
        btree({ mysqlType: 'VARCHAR', collation: 'ascii_bin', length: 1011 })
      )
    ).to.equal(1024);
  });

  it('sizes HASH direct and digest representations by the spec table', () => {
    expect(planIndex(hash({ mysqlType: 'BIGINT' })).hashKind).to.equal(
      'bigint'
    );
    expect(getMaxIndexBytes(hash({ mysqlType: 'BIGINT' }))).to.equal(8);
    expect(getMaxIndexBytes(hash({ mysqlType: 'BIT', length: 53 }))).to.equal(
      7
    );
    expect(getMaxIndexBytes(hash({ mysqlType: 'BIT', length: 54 }))).to.equal(
      7
    );
    expect(planIndex(hash({ mysqlType: 'BIT', length: 64 })).hashKind).to.equal(
      'bigint'
    );
    expect(getMaxIndexBytes(hash({ mysqlType: 'BIT', length: 64 }))).to.equal(
      8
    );
    expect(planIndex(hash({ mysqlType: 'BIT', length: 53 })).hashKind).to.equal(
      'number'
    );
    expect(
      getMaxIndexBytes(hash({ mysqlType: 'DECIMAL', precision: 15, scale: 2 }))
    ).to.equal(8);
    expect(
      getMaxIndexBytes(hash({ mysqlType: 'DECIMAL', precision: 16, scale: 2 }))
    ).to.equal(wideDecimalWidth(16, true));
    expect(getMaxIndexBytes(hash({ mysqlType: 'DATE' }))).to.equal(32);
    expect(getMaxIndexBytes(hash({ mysqlType: 'DATETIME' }))).to.equal(32);
    expect(getMaxIndexBytes(hash({ mysqlType: 'YEAR' }))).to.equal(32);
    expect(
      getMaxIndexBytes(hash({ mysqlType: 'INT', nullable: true }))
    ).to.equal(32);
    expect(
      getMaxIndexBytes(hash({ mysqlType: 'INT' }, { mysqlType: 'INT' }))
    ).to.equal(32);
  });

  it('switches character HASH output at 32 canonical bytes', () => {
    const ascii = (length: number) =>
      hash({ mysqlType: 'VARCHAR', collation: 'ascii_bin', length });
    expect(planIndex(ascii(31)).hashKind).to.equal('string');
    expect(getMaxIndexBytes(ascii(31))).to.equal(31);
    expect(planIndex(ascii(32)).hashKind).to.equal('digest');
    expect(getMaxIndexBytes(ascii(32))).to.equal(32);

    const utf8 = (length: number) =>
      hash({ mysqlType: 'TEXT', collation: 'utf8mb4_0900_ai_ci', length });
    expect(planIndex(utf8(7)).hashKind).to.equal('string');
    expect(getMaxIndexBytes(utf8(7))).to.equal(28);
    expect(planIndex(utf8(8)).hashKind).to.equal('digest');
    expect(getMaxIndexBytes(utf8(8))).to.equal(32);
  });

  it('switches binary HASH output at 2048 bytes', () => {
    expect(
      planIndex(hash({ mysqlType: 'VARBINARY', length: 2048 })).hashKind
    ).to.equal('buffer');
    expect(
      getMaxIndexBytes(hash({ mysqlType: 'VARBINARY', length: 2048 }))
    ).to.equal(2048);
    expect(
      planIndex(hash({ mysqlType: 'VARBINARY', length: 2049 })).hashKind
    ).to.equal('digest');
    expect(
      getMaxIndexBytes(hash({ mysqlType: 'VARBINARY', length: 2049 }))
    ).to.equal(32);
  });
});

describe('index plan aliases', () => {
  it('resolves INTEGER to INT', () => {
    expect(planIndex(btree({ mysqlType: 'INTEGER' }))).to.deep.equal(
      planIndex(btree({ mysqlType: 'INT' }))
    );
  });

  it('resolves SERIAL to an unsigned bigint', () => {
    const [column] = planIndex(hash({ mysqlType: 'SERIAL' })).columns;
    expect(column?.isBigint).to.equal(true);
    expect(column?.signed).to.equal(false);
    expect(column?.max).to.equal(2n ** 64n - 1n);
  });

  it('keeps BOOL signedness from the declared flag', () => {
    const [signed] = planIndex(btree({ mysqlType: 'BOOL' })).columns;
    const [unsigned] = planIndex(
      btree({ mysqlType: 'BOOLEAN', unsigned: true })
    ).columns;
    expect(signed?.min).to.equal(-128n);
    expect(signed?.max).to.equal(127n);
    expect(unsigned?.min).to.equal(0n);
    expect(unsigned?.max).to.equal(255n);
  });

  it('resolves DEC and NUMERIC to DECIMAL', () => {
    const decimal = planIndex(
      btree({ mysqlType: 'DECIMAL', precision: 10, scale: 2 })
    );
    expect(
      planIndex(btree({ mysqlType: 'DEC', precision: 10, scale: 2 }))
    ).to.deep.equal(decimal);
    expect(
      planIndex(btree({ mysqlType: 'NUMERIC', precision: 10, scale: 2 }))
    ).to.deep.equal(decimal);
  });

  it('resolves DOUBLE PRECISION and REAL to DOUBLE', () => {
    const double = planIndex(btree({ mysqlType: 'DOUBLE' })).columns;
    expect(
      planIndex(btree({ mysqlType: 'DOUBLE PRECISION' })).columns
    ).to.deep.equal(double);
    expect(planIndex(btree({ mysqlType: 'REAL' })).columns).to.deep.equal(
      double
    );
    expect(planIndex(btree({ mysqlType: 'FLOAT' })).columns[0]?.kind).to.equal(
      'float'
    );
  });

  it('maps character and binary aliases to their kinds', () => {
    const kinds = [
      ['CHARACTER VARYING', 'ascii_bin', 'char'],
      ['NVARCHAR', 'ascii_bin', 'char'],
      ['NCHAR', 'ascii_bin', 'char'],
      ['CHAR', 'ascii_bin', 'char'],
      ['LONGTEXT', 'ascii_bin', 'char'],
    ] as const;
    for (const [mysqlType, collation, kind] of kinds) {
      expect(
        planIndex(btree({ mysqlType, collation, length: 4 })).columns[0]?.kind
      ).to.equal(kind);
    }
    expect(
      planIndex(btree({ mysqlType: 'LONGBLOB', length: 4 })).columns[0]?.kind
    ).to.equal('binary');
    expect(
      planIndex(btree({ mysqlType: 'BINARY', length: 4 })).columns[0]?.kind
    ).to.equal('binary');
  });
});

describe('index plan validation', () => {
  const rejects = (spec: unknown) => {
    expect(() => planIndex(spec as IndexSpec)).to.throw();
  };

  it('rejects malformed top-level specs', () => {
    rejects(null);
    rejects({ indexType: 'BTREE', columns: [] });
    rejects({ indexType: 'BTREE' });
    rejects({ indexType: 'GIST', columns: [{ mysqlType: 'INT' }] });
  });

  it('rejects unknown and unsupported types', () => {
    for (const mysqlType of [
      'JSON',
      'ENUM',
      'SET',
      'GEOMETRY',
      'POINT',
      'NOPE',
    ]) {
      rejects(btree({ mysqlType } as never));
    }
  });

  it('rejects missing or unsupported collations', () => {
    rejects(btree({ mysqlType: 'VARCHAR', length: 4 } as never));
    rejects(
      btree({
        mysqlType: 'VARCHAR',
        collation: 'latin1_bin',
        length: 4,
      } as never)
    );
    rejects(
      btree({
        mysqlType: 'VARCHAR',
        collation: 'utf8mb4_bin',
        length: 4,
      } as never)
    );
  });

  it('accepts every supported collation', () => {
    for (const collation of COLLATION_NAMES) {
      expect(() =>
        planIndex(btree({ mysqlType: 'CHAR', collation, length: 2 }))
      ).not.to.throw();
    }
  });

  it('rejects invalid character and binary lengths', () => {
    rejects(
      btree({ mysqlType: 'VARCHAR', collation: 'ascii_bin', length: -1 })
    );
    rejects(
      btree({ mysqlType: 'VARCHAR', collation: 'ascii_bin', length: 1.5 })
    );
    rejects(
      btree({ mysqlType: 'VARCHAR', collation: 'ascii_bin', length: NaN })
    );
    rejects(
      btree({ mysqlType: 'VARCHAR', collation: 'ascii_bin', length: Infinity })
    );
    rejects(btree({ mysqlType: 'VARBINARY', length: -1 }));
    rejects(btree({ mysqlType: 'VARBINARY', length: 0.5 }));
    rejects(btree({ mysqlType: 'VARBINARY', length: NaN }));
  });

  it('rejects BIT widths outside 1 through 64', () => {
    rejects(btree({ mysqlType: 'BIT', length: 0 }));
    rejects(btree({ mysqlType: 'BIT', length: 65 }));
    rejects(btree({ mysqlType: 'BIT', length: 1.5 }));
    rejects(btree({ mysqlType: 'BIT' } as never));
  });

  it('rejects invalid DECIMAL precision and scale', () => {
    rejects(btree({ mysqlType: 'DECIMAL', precision: 0, scale: 0 }));
    rejects(btree({ mysqlType: 'DECIMAL', precision: 66, scale: 0 }));
    rejects(btree({ mysqlType: 'DECIMAL', precision: 10.5, scale: 0 }));
    rejects(btree({ mysqlType: 'DECIMAL', precision: 10, scale: -1 }));
    rejects(btree({ mysqlType: 'DECIMAL', precision: 10, scale: 31 }));
    rejects(btree({ mysqlType: 'DECIMAL', precision: 10, scale: 11 }));
    rejects(btree({ mysqlType: 'DECIMAL', precision: NaN, scale: 0 }));
  });

  it('rejects overflowing summed lengths and reports oversized BTREE definitions', () => {
    const huge = Number.MAX_SAFE_INTEGER;
    const quarter = Math.floor(huge / 4);
    rejects(btree({ mysqlType: 'VARBINARY', length: huge }));
    rejects(
      btree(
        { mysqlType: 'VARBINARY', length: quarter },
        { mysqlType: 'VARBINARY', length: quarter },
        { mysqlType: 'VARBINARY', length: quarter }
      )
    );
    expect(() =>
      planIndex(btree({ mysqlType: 'VARBINARY', length: 5000 }))
    ).not.to.throw();
    expect(
      getMaxIndexBytes(btree({ mysqlType: 'VARBINARY', length: 5000 }))
    ).to.be.above(1012);
  });

  it('rejects invalid columns in HASH specs', () => {
    rejects(hash({ mysqlType: 'JSON' } as never));
    rejects(hash({ mysqlType: 'VARBINARY', length: -1 }));
  });
});

describe('index plan snapshots', () => {
  it('does not change after the source spec is mutated', () => {
    const column = {
      mysqlType: 'VARCHAR',
      collation: 'ascii_bin',
      length: 10,
      nullable: true,
    } as const;
    const columns: {
      mysqlType: string;
      collation?: string;
      length?: number;
      nullable?: boolean;
    }[] = [{ ...column }, { mysqlType: 'INT' }];
    const spec = { indexType: 'BTREE', columns } as unknown as IndexSpec;
    const before = planIndex(spec);
    const expected = JSON.stringify(before, bigintReplacer);

    const first = columns[0];
    if (first === undefined) {
      throw new Error('missing column');
    }
    first.mysqlType = 'BIGINT';
    first.length = 999;
    first.nullable = false;
    columns.push({ mysqlType: 'BLOB', length: 4 });

    expect(JSON.stringify(before, bigintReplacer)).to.equal(expected);
  });
});

function bigintReplacer(_key: string, value: unknown): unknown {
  return typeof value === 'bigint' ? value.toString() : value;
}

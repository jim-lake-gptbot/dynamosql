import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import { describe, it } from 'mocha';

import type { CollationName } from '../src/collations';
import {
  INDEX_TX_ID_BYTES,
  createBtreeScanner,
  createIndexEncoder,
  type BtreeIndexSpec,
  type IndexColumn,
  type KeyRange,
} from '../src/index';
import { hexText } from './helpers/strings';
import { compareBytes } from './order';

interface Bound {
  readonly values: readonly unknown[];
  readonly inclusive: boolean;
}

interface LooseScanner {
  range: (
    lower: Bound,
    upper: Bound,
    snapshotTxId?: number | bigint
  ) => KeyRange | null;
  like: (leading: readonly unknown[], prefixText: string) => KeyRange;
}

type LooseEncoder = (
  values: readonly unknown[],
  txId: number | bigint,
  changeOrdinal: number
) => readonly ['ALL', Buffer];

interface Col {
  readonly def: IndexColumn;
  readonly domain: readonly unknown[];
  readonly encode: LooseEncoder;
}

interface RowSpec {
  readonly values: readonly unknown[];
  readonly txId: number | bigint;
  readonly ordinal: number;
}

interface Row extends RowSpec {
  readonly key: Buffer;
  readonly frames: readonly Uint8Array[];
}

interface Dataset {
  readonly cols: readonly Col[];
  readonly scan: LooseScanner;
  readonly rows: readonly Row[];
}

type Rng = () => number;

function rng(seed: number): Rng {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function pick<T>(items: readonly T[], next: Rng): T {
  return items[Math.floor(next() * items.length)] as T;
}

function randomTxId(next: Rng): number | bigint {
  if (next() < 0.5) return Math.floor(next() * 2 ** 53);
  return (
    BigInt(Math.floor(next() * 2 ** 32)) * 2n ** 32n +
    BigInt(Math.floor(next() * 2 ** 32))
  );
}

function randomOrdinal(next: Rng): number {
  if (next() < 0.2) return pick([0, 1, 0xffffffff], next);
  return Math.floor(next() * 0x100000000);
}

function btreeSpec(...columns: IndexColumn[]): BtreeIndexSpec {
  return {
    indexType: 'BTREE',
    columns: columns as unknown as readonly [IndexColumn, ...IndexColumn[]],
  };
}

function loose(spec: BtreeIndexSpec): {
  encode: LooseEncoder;
  scan: LooseScanner;
} {
  return {
    encode: createIndexEncoder(spec) as unknown as LooseEncoder,
    scan: createBtreeScanner(spec) as unknown as LooseScanner,
  };
}

function column(def: IndexColumn, domain: readonly unknown[]): Col {
  return { def, domain, encode: loose(btreeSpec(def)).encode };
}

function frameOf(col: Col, value: unknown): Uint8Array {
  const key = col.encode([value], 0, 0)[1];
  return key.subarray(0, key.length - INDEX_TX_ID_BYTES);
}

function dataset(cols: readonly Col[], specs: readonly RowSpec[]): Dataset {
  const { encode, scan } = loose(btreeSpec(...cols.map((c) => c.def)));
  const rows = specs.map((spec): Row => ({
    ...spec,
    key: encode(spec.values, spec.txId, spec.ordinal)[1],
    frames: cols.map((c, i) => frameOf(c, spec.values[i])),
  }));
  return { cols, scan, rows };
}

function randomRows(cols: readonly Col[], count: number, next: Rng): RowSpec[] {
  return Array.from({ length: count }, () => ({
    values: cols.map((c) => pick(c.domain, next)),
    txId: randomTxId(next),
    ordinal: randomOrdinal(next),
  }));
}

function boundFrames(ds: Dataset, values: readonly unknown[]): Uint8Array[] {
  return values.map((v, i) => frameOf(ds.cols[i] as Col, v));
}

function compareTuple(
  frames: readonly Uint8Array[],
  bound: readonly Uint8Array[]
): number {
  for (let i = 0; i < bound.length; i++) {
    const c = compareBytes(frames[i] as Uint8Array, bound[i] as Uint8Array);
    if (c !== 0) return c;
  }
  return 0;
}

function show(value: unknown): string {
  if (value === null) return 'NULL';
  if (typeof value === 'bigint') return `${value.toString()}n`;
  if (value instanceof Uint8Array) {
    return `0x${Buffer.from(value).toString('hex')}`;
  }
  return JSON.stringify(value);
}

function showBound(bound: Bound): string {
  const body = bound.values.map(show).join(', ');
  return bound.inclusive ? `[${body}]` : `(${body})`;
}

function rowLabel(row: Row): string {
  return `(${row.values.map(show).join(', ')}) txId ${String(row.txId)} ordinal ${String(row.ordinal)}`;
}

function assertRange(
  ds: Dataset,
  lower: Bound,
  upper: Bound,
  label: string,
  snapshotTxId?: number | bigint
): void {
  const lowerFrames = boundFrames(ds, lower.values);
  const upperFrames = boundFrames(ds, upper.values);
  const range = ds.scan.range(lower, upper, snapshotTxId);
  for (const row of ds.rows) {
    const lowerCmp = compareTuple(row.frames, lowerFrames);
    const upperCmp = compareTuple(row.frames, upperFrames);
    let expected =
      (lowerCmp > 0 || (lowerCmp === 0 && lower.inclusive)) &&
      (upperCmp < 0 || (upperCmp === 0 && upper.inclusive));
    if (
      expected &&
      snapshotTxId !== undefined &&
      upper.inclusive &&
      upper.values.length === ds.cols.length &&
      upperCmp === 0 &&
      BigInt(row.txId) > BigInt(snapshotTxId)
    ) {
      expected = false;
    }
    const name = `${label} ${showBound(lower)}..${showBound(upper)} row ${rowLabel(row)}`;
    if (range === null) {
      expect(expected, `${name}: scanner returned null`).to.equal(false);
    } else {
      const inside =
        compareBytes(range.low, row.key) <= 0 &&
        compareBytes(row.key, range.high) <= 0;
      expect(inside, `${name}: membership`).to.equal(expected);
    }
  }
}

function inRange(key: Buffer, range: KeyRange): boolean {
  return (
    compareBytes(range.low, key) <= 0 && compareBytes(key, range.high) <= 0
  );
}

function randomBound(ds: Dataset, next: Rng): Bound {
  const len = Math.floor(next() * (ds.cols.length + 1));
  const values =
    next() < 0.4
      ? pick(ds.rows, next).values.slice(0, len)
      : ds.cols.slice(0, len).map((c) => pick(c.domain, next));
  return { values, inclusive: next() < 0.5 };
}

function b(values: readonly unknown[], inclusive: boolean): Bound {
  return { values, inclusive };
}

const SPEC_A = [
  column({ mysqlType: 'INT', nullable: true }, [null, -3, 0, 5, 2147483647]),
  column(
    {
      mysqlType: 'VARCHAR',
      collation: 'ascii_general_ci',
      length: 8,
      nullable: true,
    },
    [null, '', 'ab', 'AB', 'ab ', 'b']
  ),
  column({ mysqlType: 'BIGINT' }, [
    0n,
    1n,
    -5n,
    9007199254740993n,
    -(2n ** 63n),
  ]),
];

const SPEC_B = [
  column({ mysqlType: 'VARCHAR', collation: 'utf8mb4_0900_ai_ci', length: 6 }, [
    'a',
    'A',
    'á',
    'a ',
    'ab',
    '',
  ]),
  column({ mysqlType: 'DATETIME', nullable: true }, [
    null,
    -1n,
    0n,
    1n,
    1700000000000000n,
  ]),
  column({ mysqlType: 'VARBINARY', length: 6, nullable: true }, [
    null,
    Buffer.alloc(0),
    Buffer.from([0]),
    Buffer.from([0, 0xff]),
    Buffer.from([0xff]),
  ]),
];

const SPEC_C = [
  column({ mysqlType: 'TINYINT', unsigned: true }, [0, 1, 127, 255]),
  column({ mysqlType: 'VARCHAR', collation: 'utf8mb4_0900_as_cs', length: 6 }, [
    'a',
    'A',
    'á',
    'a ',
    '',
  ]),
  column({ mysqlType: 'DECIMAL', precision: 10, scale: 2, nullable: true }, [
    null,
    -1.5,
    0,
    0.01,
    99999999.99,
  ]),
];

const SPEC_D = [
  column({ mysqlType: 'VARBINARY', length: 4, nullable: true }, [
    null,
    Buffer.from([0xff]),
    Buffer.from([0]),
    Buffer.from([0, 0xff]),
    Buffer.alloc(0),
    Buffer.from([0xff, 0xff]),
  ]),
];

const SPEC_E = [
  column({ mysqlType: 'YEAR' }, [1901, 1999, 2024, 2155]),
  column({ mysqlType: 'DOUBLE', nullable: true }, [null, -1.5, 0, 2.25, 1e300]),
  column({ mysqlType: 'VARCHAR', collation: 'utf8mb4_0900_bin', length: 6 }, [
    '',
    'a',
    'a ',
    'é',
    'ab',
  ]),
];

const RANDOM_SPECS: readonly [string, readonly Col[]][] = [
  ['INT, VARCHAR ci, BIGINT', SPEC_A],
  ['VARCHAR ai_ci, DATETIME, VARBINARY', SPEC_B],
  ['TINYINT unsigned, VARCHAR as_cs, DECIMAL', SPEC_C],
  ['VARBINARY(4)', SPEC_D],
  ['YEAR, DOUBLE, VARCHAR bin', SPEC_E],
];

describe('BTREE scanner randomized ranges', () => {
  RANDOM_SPECS.forEach(([name, cols], index) => {
    it(`matches the membership oracle for ${name}`, () => {
      const next = rng(0x1000 + index);
      const ds = dataset(cols, randomRows(cols, 150, next));
      for (let q = 0; q < 60; q++) {
        const lower = randomBound(ds, next);
        const upper = randomBound(ds, next);
        assertRange(ds, lower, upper, `query ${String(q)}`);
      }
    });
  });

  it('matches the membership oracle for typical engine predicates', () => {
    const ds = dataset(SPEC_A, randomRows(SPEC_A, 150, rng(0x2000)));
    const cases: [string, Bound, Bound][] = [
      ['a = 5', b([5], true), b([5], true)],
      ['a IS NULL', b([null], true), b([null], true)],
      ['a IS NOT NULL', b([null], false), b([], true)],
      ['a > 0', b([0], false), b([], true)],
      ['a >= 0', b([0], true), b([], true)],
      ['a < 5', b([null], false), b([5], false)],
      ['a <= 5', b([null], false), b([5], true)],
      ['a = 5 AND b > "a"', b([5, 'a'], false), b([5], true)],
      ['a = 5 AND b BETWEEN "a" AND "b"', b([5, 'a'], true), b([5, 'b'], true)],
      ['a = 5 AND b IS NULL', b([5, null], true), b([5, null], true)],
      [
        'a = 5 AND b = "ab" AND c <= 10n',
        b([5, 'ab'], true),
        b([5, 'ab', 10n], true),
      ],
      [
        'a = 5 AND b = "ab" AND c = 0n',
        b([5, 'ab', 0n], true),
        b([5, 'ab', 0n], true),
      ],
    ];
    for (const [label, lower, upper] of cases) {
      assertRange(ds, lower, upper, label);
    }
  });
});

describe('BTREE scanner empty ranges', () => {
  const scan = loose(
    btreeSpec(
      { mysqlType: 'INT', nullable: true },
      {
        mysqlType: 'VARCHAR',
        collation: 'ascii_general_ci',
        length: 8,
        nullable: true,
      },
      { mysqlType: 'BIGINT' }
    )
  ).scan;

  it('returns null for an exclusive lower bound with no values', () => {
    expect(scan.range(b([], false), b([], true))).to.equal(null);
  });

  it('returns null for an exclusive upper bound with no values', () => {
    expect(scan.range(b([], true), b([], false))).to.equal(null);
  });

  it('returns null when the lower bound sorts after the upper bound', () => {
    expect(scan.range(b([5], true), b([3], true))).to.equal(null);
    expect(scan.range(b([5, 'b'], true), b([5, 'a'], true))).to.equal(null);
  });
});

describe('BTREE scanner snapshot transaction bound', () => {
  const cols = [
    column({ mysqlType: 'INT' }, []),
    column({ mysqlType: 'VARCHAR', collation: 'ascii_bin', length: 8 }, []),
  ];
  const txIds: (number | bigint)[] = [
    0,
    5,
    100,
    100n,
    101,
    2 ** 40,
    2n ** 40n,
    2n ** 40n + 1n,
  ];
  const specs: RowSpec[] = [];
  for (const txId of txIds) {
    for (const ordinal of [0, 0xffffffff]) {
      specs.push({ values: [7, 'x'], txId, ordinal });
    }
  }
  specs.push({ values: [7, 'y'], txId: 5, ordinal: 0 });
  specs.push({ values: [6, 'x'], txId: 0, ordinal: 0 });
  specs.push({ values: [8, 'x'], txId: 100, ordinal: 0 });
  const ds = dataset(cols, specs);

  for (const snapshot of [100, 100n, 2n ** 40n]) {
    it(`excludes the exact tuple above snapshot ${String(snapshot)}`, () => {
      assertRange(
        ds,
        b([7, 'x'], true),
        b([7, 'x'], true),
        'snapshot',
        snapshot
      );
    });
  }

  it('includes every version of the exact tuple without a snapshot', () => {
    assertRange(ds, b([7, 'x'], true), b([7, 'x'], true), 'no snapshot');
  });

  it('ignores the snapshot for an exclusive or partial upper bound', () => {
    assertRange(
      ds,
      b([7, 'x'], true),
      b([7, 'x'], false),
      'exclusive upper',
      100
    );
    assertRange(ds, b([7], true), b([7], true), 'partial upper', 0);
  });
});

interface LikeOracle {
  collation: CollationName;
  values: string[];
  prefixes: string[];
  matches: number[][];
}

const { like: likeOracle } = JSON.parse(
  readFileSync(new URL('./fixtures/oracle.json', import.meta.url), 'utf8')
) as { like: LikeOracle[] };

const EXACT = new Set<CollationName>([
  'ascii_bin',
  'ascii_general_ci',
  'utf8mb4_0900_bin',
]);

describe('BTREE scanner LIKE ranges against the MySQL oracle', () => {
  for (const fixture of likeOracle) {
    it(`covers every MySQL LIKE match for ${fixture.collation}`, () => {
      const values = fixture.values.map(hexText);
      const cols = [
        column({ mysqlType: 'INT' }, []),
        column(
          { mysqlType: 'VARCHAR', collation: fixture.collation, length: 12 },
          []
        ),
        column({ mysqlType: 'INT' }, []),
      ];
      const meta: { lead: number; vi: number }[] = [];
      const specs: RowSpec[] = [];
      values.forEach((value, vi) => {
        for (const lead of [6, 7, 8]) {
          meta.push({ lead, vi });
          specs.push({
            values: [lead, value, vi % 5],
            txId: vi * 7 + 1,
            ordinal: lead === 7 ? 0xffffffff : 0,
          });
        }
      });
      const ds = dataset(cols, specs);
      const exact = EXACT.has(fixture.collation);

      fixture.prefixes.forEach((hex, j) => {
        const prefix = hexText(hex);
        const matched = new Set(fixture.matches[j]);
        const range = ds.scan.like([7], prefix);
        ds.rows.forEach((row, r) => {
          const m = meta[r] as { lead: number; vi: number };
          const inside = inRange(row.key, range);
          const name = `LIKE ${JSON.stringify(prefix)} row ${rowLabel(row)}`;
          if (m.lead !== 7) {
            expect(inside, `${name}: other leading value`).to.equal(false);
          } else if (matched.has(m.vi)) {
            expect(inside, `${name}: MySQL match`).to.equal(true);
          } else if (exact) {
            expect(inside, `${name}: MySQL non-match`).to.equal(false);
          }
        });
      });
    });
  }

  for (const fixture of likeOracle) {
    it(`handles NULL and the empty prefix without a leading column for ${fixture.collation}`, () => {
      const values = fixture.values.map(hexText);
      const cols = [
        column(
          {
            mysqlType: 'VARCHAR',
            collation: fixture.collation,
            length: 12,
            nullable: true,
          },
          []
        ),
      ];
      const specs: RowSpec[] = [
        { values: [null], txId: 1, ordinal: 0 },
        ...values.map((value, vi) => ({
          values: [value],
          txId: vi + 2,
          ordinal: 0,
        })),
      ];
      const ds = dataset(cols, specs);
      const exact = EXACT.has(fixture.collation);

      fixture.prefixes.forEach((hex, j) => {
        const prefix = hexText(hex);
        const matched = new Set(fixture.matches[j]);
        const range = ds.scan.like([], prefix);
        expect(
          inRange(ds.rows[0]?.key as Buffer, range),
          `LIKE ${JSON.stringify(prefix)} NULL row`
        ).to.equal(false);
        values.forEach((_, vi) => {
          const row = ds.rows[vi + 1] as Row;
          const inside = inRange(row.key, range);
          const name = `LIKE ${JSON.stringify(prefix)} row ${rowLabel(row)}`;
          if (prefix === '') {
            expect(inside, `${name}: empty prefix`).to.equal(true);
          } else if (matched.has(vi)) {
            expect(inside, `${name}: MySQL match`).to.equal(true);
          } else if (exact) {
            expect(inside, `${name}: MySQL non-match`).to.equal(false);
          }
        });
      });
    });
  }
});

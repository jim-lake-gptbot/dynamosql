import {
  COLLATION_NAMES,
  type CollationName,
  createIndexEncoder,
  getMaxIndexBytes,
  type IndexSpec,
} from '../src/index';

type Column = IndexSpec['columns'][number];

class Lcg {
  private state: bigint;
  constructor(seed: bigint) {
    this.state = seed;
  }
  next(): number {
    this.state =
      (this.state * 6364136223846793005n + 1442695040888963407n) &
      ((1n << 64n) - 1n);
    return Number(this.state >> 33n);
  }
  int(lo: number, hi: number): number {
    return lo + (this.next() % (hi - lo + 1));
  }
  pick<T>(items: readonly T[]): T {
    return items[this.next() % items.length] as T;
  }
  bool(): boolean {
    return (this.next() & 1) === 1;
  }
}

const SCALARS = [0x61, 0x20, 0x00, 0xe9, 0x4e2d, 0x1f600, 0x10ffff, 0x7f];

const randomString = (
  rng: Lcg,
  collation: CollationName,
  length: number
): string => {
  const astral = collation.startsWith('ascii') ? false : true;
  const n = rng.int(0, length);
  let out = '';
  for (let i = 0; i < n; i++) {
    const cp = astral
      ? rng.pick(SCALARS)
      : rng.pick(SCALARS.filter((c) => c < 0x80));
    out += String.fromCodePoint(cp);
  }
  return out;
};

const randomColumn = (rng: Lcg, collation: CollationName): Column => {
  const kind = rng.int(0, 12);
  const nullable = rng.bool();
  switch (kind) {
    case 0:
      return { mysqlType: 'TINYINT', nullable };
    case 1:
      return { mysqlType: 'BIGINT', unsigned: true, nullable };
    case 2:
      return { mysqlType: 'BOOL', nullable };
    case 3:
      return { mysqlType: 'BIT', length: rng.int(1, 64), nullable };
    case 4:
      return { mysqlType: 'DECIMAL', precision: 10, scale: 2, nullable };
    case 5:
      return { mysqlType: 'DECIMAL', precision: 40, scale: 4, nullable };
    case 6:
      return { mysqlType: 'DOUBLE', nullable };
    case 7:
      return { mysqlType: 'DATETIME', nullable };
    case 8:
      return { mysqlType: 'TIME', nullable };
    case 9:
      return { mysqlType: 'YEAR', nullable };
    case 10:
      return { mysqlType: 'VARBINARY', length: rng.int(1, 64), nullable };
    default:
      return {
        mysqlType: 'VARCHAR',
        collation,
        length: rng.int(1, 40),
        nullable,
      };
  }
};

const seed = BigInt(process.argv[2] ?? '20260611');
const count = Number(process.argv[3] ?? '200');
const rng = new Lcg(seed);
let checked = 0;
let maxSeen = 0;
let maxBound = 0;

for (let i = 0; i < count; i++) {
  const collation = rng.pick(COLLATION_NAMES);
  const columns = Array.from({ length: rng.int(1, 3) }, () =>
    randomColumn(rng, collation)
  ) as unknown as IndexSpec['columns'];
  const spec: IndexSpec = { indexType: 'BTREE', columns };
  const bound = getMaxIndexBytes(spec);
  const encode = (...args: [unknown[], number, number]): Buffer =>
    (
      createIndexEncoder(spec) as unknown as (
        values: unknown[],
        txId: number,
        ordinal: number
      ) => readonly ['ALL', Buffer]
    )(...args)[1];
  const values = columns.map((c) => {
    if (c.nullable && rng.bool()) return null;
    switch (c.mysqlType) {
      case 'BIGINT':
        return BigInt(rng.int(0, 1_000_000));
      case 'DECIMAL':
        return c.precision <= 15
          ? rng.int(-99999, 99999) / 100
          : BigInt(rng.int(-99999, 99999));
      case 'BIT':
        return c.length > 53
          ? BigInt(rng.int(0, 1000))
          : rng.int(0, Math.min(1000, 2 ** c.length - 1));
      case 'DOUBLE':
        return rng.int(-1000, 1000) / 7;
      case 'DATETIME':
        return BigInt(rng.int(0, 1000)) * 1000000n;
      case 'TIME':
        return rng.int(-3020399000000, 3020399000000);
      case 'YEAR':
        return 1901 + rng.int(0, 254);
      case 'VARBINARY':
        return Buffer.alloc(rng.int(0, c.length), rng.int(0, 255));
      case 'VARCHAR':
        return randomString(rng, c.collation, c.length);
      case 'BOOL':
        return rng.int(-1, 2);
      case 'TINYINT':
        return rng.int(-128, 127);
      default:
        return 0;
    }
  }) as never[];
  const key = encode(values, rng.int(0, 1_000_000), rng.int(0, 1000));
  if (key.length > bound) {
    throw new Error(
      `seed ${String(seed)} case ${String(i)}: key ${String(key.length)} > bound ${String(bound)}`
    );
  }
  checked++;
  maxSeen = Math.max(maxSeen, key.length);
  maxBound = Math.max(maxBound, bound);
}

process.stdout.write(
  `sizing probe seed ${String(seed)}: ${String(checked)} BTREE keys within bound, max key ${String(maxSeen)} bytes, max bound ${String(maxBound)} bytes\n`
);

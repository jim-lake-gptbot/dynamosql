import { readFileSync } from 'node:fs';
import { expect } from 'chai';
import { describe, it } from 'mocha';
import {
  COLLATION_NAMES,
  createIndexEncoder,
  type CollationName,
  getMaxIndexBytes,
  type IndexSpec,
} from '../src/index';
import { expectAscending, expectSameOrder, type OrderItem } from './order';

interface OracleRow {
  collation: CollationName;
  value_hex: string;
  weight_hex: string;
}

interface StorageRanks {
  ranks: number[];
}

const oracle = JSON.parse(
  readFileSync(new URL('./fixtures/oracle.json', import.meta.url), 'utf8')
) as {
  utf8: OracleRow[];
  ascii: OracleRow[];
  storage: Record<CollationName, StorageRanks>;
};

const storageInputs = JSON.parse(
  readFileSync(
    new URL('./fixtures/storage_inputs.json', import.meta.url),
    'utf8'
  )
) as Record<CollationName, string[]>;

const declaredLength: Record<CollationName, number> = {
  ascii_bin: 1011,
  ascii_general_ci: 1011,
  utf8mb4_0900_bin: 100,
  utf8mb4_0900_ai_ci: 100,
  utf8mb4_0900_as_ci: 100,
  utf8mb4_0900_as_cs: 100,
};

const CASE_INSENSITIVE: readonly CollationName[] = [
  'ascii_general_ci',
  'utf8mb4_0900_ai_ci',
  'utf8mb4_0900_as_ci',
];

const scalarCount = (value: string): number => Array.from(value).length;

type Key = (v: unknown[], t: number, o: number) => Buffer;

const btreeKeyEncoder = (spec: IndexSpec): Key => {
  const encode = createIndexEncoder(spec) as unknown as (
    v: unknown[],
    t: number,
    o: number
  ) => readonly ['ALL', Buffer];
  return (v, t, o) => encode(v, t, o)[1];
};

const varcharSpec = (collation: CollationName): IndexSpec => ({
  indexType: 'BTREE',
  columns: [
    { mysqlType: 'VARCHAR', collation, length: declaredLength[collation] },
  ],
});

const oracleSamples = (collation: CollationName): OrderItem[] => {
  const encode = btreeKeyEncoder(varcharSpec(collation));
  const length = declaredLength[collation];
  return [...oracle.utf8, ...oracle.ascii]
    .filter((row) => row.collation === collation)
    .flatMap((row, i): OrderItem[] => {
      const value = Buffer.from(row.value_hex, 'hex').toString('utf8');
      if (scalarCount(value) > length) {
        return [];
      }
      return [
        {
          id: `${collation} sample ${String(i)} ${row.value_hex}`,
          oracle: Buffer.from(row.weight_hex, 'hex'),
          ours: encode([value], 1, 0),
        },
      ];
    });
};

const storageSamples = (collation: CollationName): OrderItem[] => {
  const encode = btreeKeyEncoder(varcharSpec(collation));
  const length = declaredLength[collation];
  const ranks = oracle.storage[collation].ranks;
  return storageInputs[collation].flatMap((value, i): OrderItem[] => {
    if (scalarCount(value) > length) {
      return [];
    }
    const rank = Buffer.alloc(4);
    rank.writeUInt32BE(ranks[i] as number);
    return [
      {
        id: `${collation} storage ${String(i)}`,
        oracle: rank,
        ours: encode([value], 1, 0),
      },
    ];
  });
};

describe('index encoder BTREE ordering against the MySQL oracle', () => {
  for (const collation of COLLATION_NAMES) {
    it(`orders oracle weight strings like MySQL for ${collation}`, () => {
      expectSameOrder(oracleSamples(collation));
    });

    it(`orders the storage corpus like MySQL for ${collation}`, () => {
      expectSameOrder(storageSamples(collation));
    });

    it(`keeps every ${collation} sample key within the declared maximum`, () => {
      const max = getMaxIndexBytes(varcharSpec(collation));
      expect(max).to.be.at.most(1024);
      for (const item of [
        ...oracleSamples(collation),
        ...storageSamples(collation),
      ]) {
        expect(item.ours.length, item.id).to.be.at.most(max);
      }
    });
  }
});

describe('index encoder composite BTREE ordering', () => {
  const ascendingStrings: Record<CollationName, string[]> = {
    ascii_bin: ['', 'a', 'a\0', 'ab', 'b'],
    ascii_general_ci: ['', 'a', 'ab', 'b'],
    utf8mb4_0900_bin: ['', 'a', 'ab', 'b', 'é'],
    utf8mb4_0900_ai_ci: ['', 'a', 'ab', 'b', 'é'],
    utf8mb4_0900_as_ci: ['', 'a', 'ab', 'b', 'é'],
    utf8mb4_0900_as_cs: ['', 'a', 'ab', 'b', 'é'],
  };

  for (const collation of COLLATION_NAMES) {
    const strings = ascendingStrings[collation];
    const length = 100;

    it(`orders (string, nullable INT) by string, then INT, for ${collation}`, () => {
      const encode = btreeKeyEncoder({
        indexType: 'BTREE',
        columns: [
          { mysqlType: 'VARCHAR', collation, length },
          { mysqlType: 'INT', nullable: true },
        ],
      });

      expectAscending(
        strings.map((s): [string, Uint8Array] => [
          `${JSON.stringify(s)}/NULL`,
          encode([s, null], 1, 0),
        ]),
        '<'
      );
      expectAscending(
        [
          ['x/NULL', encode(['x', null], 1, 0)],
          ['x/-2147483648', encode(['x', -2147483648], 1, 0)],
          ['x/-1', encode(['x', -1], 1, 0)],
          ['x/0', encode(['x', 0], 1, 0)],
          ['x/1', encode(['x', 1], 1, 0)],
          ['x/2147483647', encode(['x', 2147483647], 1, 0)],
        ],
        '<'
      );
    });

    it(`orders (nullable INT, string) by INT, then string, for ${collation}`, () => {
      const encode = btreeKeyEncoder({
        indexType: 'BTREE',
        columns: [
          { mysqlType: 'INT', nullable: true },
          { mysqlType: 'VARCHAR', collation, length },
        ],
      });

      expectAscending(
        [
          ['NULL/x', encode([null, 'x'], 1, 0)],
          ['-1/x', encode([-1, 'x'], 1, 0)],
          ['0/x', encode([0, 'x'], 1, 0)],
          ['1/x', encode([1, 'x'], 1, 0)],
        ],
        '<'
      );
      expectAscending(
        strings.map((s): [string, Uint8Array] => [
          `5/${JSON.stringify(s)}`,
          encode([5, s], 1, 0),
        ]),
        '<'
      );
    });

    it(`ties all columns and orders by TX_ID then change ordinal for ${collation}`, () => {
      const encode = btreeKeyEncoder({
        indexType: 'BTREE',
        columns: [
          { mysqlType: 'VARCHAR', collation, length },
          { mysqlType: 'INT', nullable: true },
        ],
      });

      expectAscending(
        [
          ['x/5/tx1/0', encode(['x', 5], 1, 0)],
          ['x/5/tx2/0', encode(['x', 5], 2, 0)],
          ['x/5/tx3/0', encode(['x', 5], 3, 0)],
        ],
        '<'
      );
      expectAscending(
        [
          ['x/5/tx7/0', encode(['x', 5], 7, 0)],
          ['x/5/tx7/1', encode(['x', 5], 7, 1)],
          ['x/5/tx7/2', encode(['x', 5], 7, 2)],
        ],
        '<'
      );
      expectAscending(
        [
          ['x/5/tx9/3', encode(['x', 5], 9, 3)],
          ['x/5/tx9/3 again', encode(['x', 5], 9, 3)],
        ],
        '='
      );
    });

    if (CASE_INSENSITIVE.includes(collation)) {
      it(`ties case variants of a string under ${collation} and keeps the second column order`, () => {
        const encode = btreeKeyEncoder({
          indexType: 'BTREE',
          columns: [
            { mysqlType: 'VARCHAR', collation, length },
            { mysqlType: 'INT', nullable: true },
          ],
        });
        expectAscending(
          [
            ['a/1', encode(['a', 1], 1, 0)],
            ['A/1', encode(['A', 1], 1, 0)],
          ],
          '='
        );
        expectAscending(
          [
            ['a/NULL', encode(['a', null], 1, 0)],
            ['A/1', encode(['A', 1], 1, 0)],
          ],
          '<'
        );
      });
    }
  }
});

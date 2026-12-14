import { createBtreeEncoder } from '../src/btree_encoder';
import type { IndexSpec } from '../src/index';
import { planIndex } from '../src/index_plan';

type Column = IndexSpec['columns'][number];

interface ComponentRow {
  readonly name: string;
  readonly column: Column;
  readonly value: unknown;
  readonly hex: string;
}

interface KeyRow {
  readonly name: string;
  readonly columns: readonly Column[];
  readonly values: readonly unknown[];
  readonly txId: number;
  readonly ordinal: number;
  readonly hex: string;
}

const SUFFIX_HEX_BYTES = 12;

const utcMicros = (
  y: number,
  mo: number,
  d: number,
  h = 0,
  mi = 0,
  s = 0,
  us = 0
): bigint => BigInt(Date.UTC(y, mo - 1, d, h, mi, s)) * 1000n + BigInt(us);

const epochDay = (y: number, mo: number, d: number): number =>
  Date.UTC(y, mo - 1, d) / 86400000;

const UNSIGNED_BIGINT: Column = { mysqlType: 'BIGINT', unsigned: true };

const componentRows: readonly ComponentRow[] = [
  {
    name: 'NULL component',
    column: { mysqlType: 'INT', nullable: true },
    value: null,
    hex: '00',
  },
  {
    name: 'Empty binary component',
    column: { mysqlType: 'VARBINARY', length: 4 },
    value: Buffer.alloc(0),
    hex: '010000',
  },
  {
    name: 'Binary 00 ff component',
    column: { mysqlType: 'VARBINARY', length: 4 },
    value: Buffer.from([0x00, 0xff]),
    hex: '0100ffff0000',
  },
  {
    name: 'Binary 61 component',
    column: { mysqlType: 'VARBINARY', length: 4 },
    value: Buffer.from([0x61]),
    hex: '01610000',
  },
  {
    name: 'ascii_bin empty string component',
    column: { mysqlType: 'CHAR', collation: 'ascii_bin', length: 4 },
    value: '',
    hex: '01',
  },
  {
    name: 'ascii_bin NUL component',
    column: { mysqlType: 'CHAR', collation: 'ascii_bin', length: 4 },
    value: '\0',
    hex: '0201',
  },
  {
    name: 'ascii_bin a component',
    column: { mysqlType: 'CHAR', collation: 'ascii_bin', length: 4 },
    value: 'a',
    hex: '6301',
  },
  {
    name: 'ascii_bin a followed by NUL component',
    column: { mysqlType: 'CHAR', collation: 'ascii_bin', length: 4 },
    value: 'a\0',
    hex: '630201',
  },
  {
    name: 'ascii_general_ci a or A component',
    column: { mysqlType: 'CHAR', collation: 'ascii_general_ci', length: 4 },
    value: 'a',
    hex: '4301',
  },
  {
    name: 'Binary 61 00 component',
    column: { mysqlType: 'VARBINARY', length: 4 },
    value: Buffer.from([0x61, 0x00]),
    hex: '016100ff0000',
  },
  {
    name: 'Signed BOOL -1 component',
    column: { mysqlType: 'BOOL' },
    value: -1,
    hex: '017f',
  },
  {
    name: 'Signed TINYINT 2 component',
    column: { mysqlType: 'TINYINT' },
    value: 2,
    hex: '0182',
  },
  {
    name: 'Signed SMALLINT 0 component',
    column: { mysqlType: 'SMALLINT' },
    value: 0,
    hex: '018000',
  },
  {
    name: 'Signed MEDIUMINT -1 component',
    column: { mysqlType: 'MEDIUMINT' },
    value: -1,
    hex: '017fffff',
  },
  {
    name: 'Signed INT 1 component',
    column: { mysqlType: 'INT' },
    value: 1,
    hex: '0180000001',
  },
  {
    name: 'BIT(9) 256 component',
    column: { mysqlType: 'BIT', length: 9 },
    value: 256,
    hex: '010100',
  },
  {
    name: 'Signed BIGINT -1 component',
    column: { mysqlType: 'BIGINT' },
    value: -1n,
    hex: '017fffffffffffffff',
  },
  {
    name: 'Signed BIGINT 0 component',
    column: { mysqlType: 'BIGINT' },
    value: 0n,
    hex: '018000000000000000',
  },
  {
    name: 'Signed BIGINT 1 component',
    column: { mysqlType: 'BIGINT' },
    value: 1n,
    hex: '018000000000000001',
  },
  {
    name: 'Unsigned BIGINT 1 component',
    column: UNSIGNED_BIGINT,
    value: 1n,
    hex: '010000000000000001',
  },
  {
    name: 'DECIMAL(4,2) -1.00 component',
    column: { mysqlType: 'DECIMAL', precision: 4, scale: 2 },
    value: -1,
    hex: '01400fffffffffffff',
  },
  {
    name: 'DECIMAL(4,2) 0.00 component',
    column: { mysqlType: 'DECIMAL', precision: 4, scale: 2 },
    value: 0,
    hex: '018000000000000000',
  },
  {
    name: 'DECIMAL(4,2) 1.00 component',
    column: { mysqlType: 'DECIMAL', precision: 4, scale: 2 },
    value: 1,
    hex: '01bff0000000000000',
  },
  {
    name: 'DECIMAL(16,2) 1.50 component, input 150n',
    column: { mysqlType: 'DECIMAL', precision: 16, scale: 2 },
    value: 150n,
    hex: '012386f26fc10095',
  },
  {
    name: 'DOUBLE -1 component',
    column: { mysqlType: 'DOUBLE' },
    value: -1,
    hex: '01400fffffffffffff',
  },
  {
    name: 'DOUBLE 0 component',
    column: { mysqlType: 'DOUBLE' },
    value: 0,
    hex: '018000000000000000',
  },
  {
    name: 'DOUBLE 1 component',
    column: { mysqlType: 'DOUBLE' },
    value: 1,
    hex: '01bff0000000000000',
  },
  {
    name: 'FLOAT -1 component',
    column: { mysqlType: 'FLOAT' },
    value: -1,
    hex: '01407fffff',
  },
  {
    name: 'FLOAT 0 component',
    column: { mysqlType: 'FLOAT' },
    value: 0,
    hex: '0180000000',
  },
  {
    name: 'FLOAT 1 component',
    column: { mysqlType: 'FLOAT' },
    value: 1,
    hex: '01bf800000',
  },
  {
    name: 'DATE 2000-01-01 component',
    column: { mysqlType: 'DATE' },
    value: epochDay(2000, 1, 1),
    hex: '0101312d65',
  },
  {
    name: 'DATETIME 9999-12-31 23:59:59.999999 component',
    column: { mysqlType: 'DATETIME' },
    value: utcMicros(9999, 12, 31, 23, 59, 59, 999999),
    hex: '0177e4c13b1ac7ffff',
  },
  {
    name: 'TIME -00:00:01.5 component',
    column: { mysqlType: 'TIME' },
    value: -1500000,
    hex: '017fffffffffe91ca0',
  },
  {
    name: 'TIMESTAMP 1970-01-01 00:00:01.000001 UTC component',
    column: { mysqlType: 'TIMESTAMP' },
    value: utcMicros(1970, 1, 1, 0, 0, 1, 1),
    hex: '0180000000000f4241',
  },
  {
    name: 'YEAR 2024 component',
    column: { mysqlType: 'YEAR' },
    value: 2024,
    hex: '01000007e8',
  },
];

const keyRows: readonly KeyRow[] = [
  {
    name: 'Unique unsigned BIGINT key 5, TX_ID 42, ordinal 0',
    columns: [UNSIGNED_BIGINT],
    values: [5n],
    txId: 42,
    ordinal: 0,
    hex: '010000000000000005000000000000002a00000000',
  },
  {
    name: 'Nonunique unsigned BIGINT key 5, TX_ID 42, ordinal 0',
    columns: [UNSIGNED_BIGINT],
    values: [5n],
    txId: 42,
    ordinal: 0,
    hex: '010000000000000005000000000000002a00000000',
  },
  {
    name: 'Same nonunique key, second row, ordinal 1, TX_ID 42',
    columns: [UNSIGNED_BIGINT],
    values: [5n],
    txId: 42,
    ordinal: 1,
    hex: '010000000000000005000000000000002a00000001',
  },
  {
    name: 'Unique NULL key, TX_ID 42, ordinal 0',
    columns: [{ mysqlType: 'BIGINT', unsigned: true, nullable: true }],
    values: [null],
    txId: 42,
    ordinal: 0,
    hex: '00000000000000002a00000000',
  },
];

const suffixRow = {
  name: 'TX_ID 42, change ordinal 1 suffix',
  hex: '000000000000002a00000001',
};

const failures: string[] = [];

const check = (name: string, actual: string, expected: string): void => {
  if (actual !== expected) {
    failures.push(`${name}: expected ${expected}, got ${actual}`);
  }
};

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex');

for (const row of componentRows) {
  const plan = planIndex({ indexType: 'BTREE', columns: [row.column] });
  const encode = createBtreeEncoder(plan);
  const full = toHex(encode([row.value], 42, 1)[1]);
  const component = full.slice(0, full.length - SUFFIX_HEX_BYTES * 2);
  check(row.name, component, row.hex);
}

check(suffixRow.name, toHex(suffixBytes()), suffixRow.hex);

for (const row of keyRows) {
  const plan = planIndex({ indexType: 'BTREE', columns: row.columns });
  const encode = createBtreeEncoder(plan);
  check(row.name, toHex(encode(row.values, row.txId, row.ordinal)[1]), row.hex);
}

function suffixBytes(): Uint8Array {
  const plan = planIndex({
    indexType: 'BTREE',
    columns: [{ mysqlType: 'TINYINT' }],
  });
  const encode = createBtreeEncoder(plan);
  const full = encode([0], 42, 1)[1];
  return full.subarray(full.length - SUFFIX_HEX_BYTES);
}

if (failures.length > 0) {
  for (const failure of failures) {
    process.stderr.write(`MISMATCH ${failure}\n`);
  }
  process.exit(1);
}

process.stdout.write(
  `btree fixtures: ${componentRows.length} component rows, ${keyRows.length} key rows, and 1 suffix row match\n`
);

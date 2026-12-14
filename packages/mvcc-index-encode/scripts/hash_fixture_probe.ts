import { createHash } from 'node:crypto';
import { createHashEncoder } from '../src/hash_encoder';
import { planIndex } from '../src/index_plan';

type Encoder = (values: readonly unknown[], pk?: unknown) => Buffer;

let failures = 0;

function report(name: string, actual: string, expected: string): void {
  if (actual === expected) {
    console.log(`ok   ${name}`);
  } else {
    failures++;
    console.error(`FAIL ${name}: expected ${expected}, got ${actual}`);
  }
}

function hexOf(value: unknown): string {
  if (Buffer.isBuffer(value)) return value.toString('hex');
  if (typeof value === 'number' || typeof value === 'bigint')
    return String(value);
  if (typeof value === 'string') return value;
  return `<${typeof value}>`;
}

function sha256Hex(bytes: Buffer): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function hexBytes(text: string): Buffer {
  return Buffer.from(text.replace(/\s+/g, ''), 'hex');
}

function u32le(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeUInt32LE(n, 0);
  return b;
}

function i32le(n: number): Buffer {
  const b = Buffer.alloc(4);
  b.writeInt32LE(n, 0);
  return b;
}

function encoder(...columns: unknown[]): Encoder {
  const encode = createHashEncoder(
    planIndex({ indexType: 'HASH', unique: true, columns } as never)
  );
  return (values, pk) => encode(values, 0, 0, pk)[0] as Buffer;
}

const ASCII_4 = { mysqlType: 'VARCHAR', collation: 'ascii_bin', length: 4 };
const INT = { mysqlType: 'INT' };
const NULLABLE_INT = { mysqlType: 'INT', nullable: true };

report('N 1 (NOT NULL INT)', hexOf(encoder(INT)([1])), '1');
report(
  'N 1.5 (DECIMAL(5,2), SQL 1.50)',
  hexOf(encoder({ mysqlType: 'DECIMAL', precision: 5, scale: 2 })([1.5])),
  '1.5'
);
report(
  'B 96000000000000 (DECIMAL(16,2), SQL 1.50 = 150n)',
  hexOf(encoder({ mysqlType: 'DECIMAL', precision: 16, scale: 2 })([150n])),
  '96000000000000'
);
report(
  'N 1 (NOT NULL DOUBLE)',
  hexOf(encoder({ mysqlType: 'DOUBLE' })([1])),
  '1'
);
report(
  'N -1 (NOT NULL DOUBLE)',
  hexOf(encoder({ mysqlType: 'DOUBLE' })([-1])),
  '-1'
);
report(
  'N 0 (NOT NULL DOUBLE -0)',
  hexOf(encoder({ mysqlType: 'DOUBLE' })([-0])),
  '0'
);
report(
  'S abc (utf8mb4_0900_bin VARCHAR(4), direct)',
  hexOf(
    encoder({ mysqlType: 'VARCHAR', collation: 'utf8mb4_0900_bin', length: 4 })(
      ['abc']
    )
  ),
  'abc'
);
report(
  'S aaaaaaaaaaaaaaaaa (ascii_bin VARCHAR(17), direct)',
  hexOf(
    encoder({ mysqlType: 'VARCHAR', collation: 'ascii_bin', length: 17 })([
      'a'.repeat(17),
    ])
  ),
  'a'.repeat(17)
);
report(
  'S AAAAAAAAAAAAAAAAA (ascii_general_ci VARCHAR(17), canonical)',
  hexOf(
    encoder({
      mysqlType: 'VARCHAR',
      collation: 'ascii_general_ci',
      length: 17,
    })(['a'.repeat(17)])
  ),
  'A'.repeat(17)
);

const normalizedRows: [string, Buffer, string][] = [
  ['BIGINT -1 normalized', writeBigIntLE(-1n, 8), 'ffffffffffffffff'],
  ['DATE 2000-01-01 normalized (10957)', i32le(10957), 'cd2a0000'],
  [
    'DATETIME 9999-12-31 23:59:59.999999 normalized',
    writeBigIntLE(253402300799999999n, 8),
    'ff5f73cc0c448403',
  ],
  [
    'TIMESTAMP 1970-01-01 00:00:01.000001 normalized',
    writeBigIntLE(1000001n, 8),
    '41420f0000000000',
  ],
  [
    'TIME -00:00:01.5 normalized',
    writeBigIntLE(-1500000n, 8),
    'a01ce9ffffffffff',
  ],
  ['YEAR 2024 normalized', i32le(2024), 'e8070000'],
  ['DECIMAL(5,2) 1.50 normalized binary64', f64le(1.5), '000000000000f83f'],
  [
    'DECIMAL(65,0) 2^53 normalized LE_28',
    writeBigIntLE(2n ** 53n, 28),
    '00000000000020000000000000000000000000000000000000000000',
  ],
];

for (const [name, bytes, expected] of normalizedRows) {
  report(`${name} (reference bytes)`, bytes.toString('hex'), expected);
}

const digestCases: [string, Encoder, unknown[], unknown, Buffer, string][] = [
  [
    'composite (ab, c)',
    encoder(ASCII_4, ASCII_4),
    ['ab', 'c'],
    undefined,
    hexBytes('02000000 6162 01000000 63'),
    '60014a36d7b05b0730e42a8b96faa1ffb4bd28469aea4000191179f01561ddb7',
  ],
  [
    'composite (a, bc)',
    encoder(ASCII_4, ASCII_4),
    ['a', 'bc'],
    undefined,
    hexBytes('01000000 61 02000000 6263'),
    '47ea6f805c5b663e33012cd34184e1398ad81a0dcea50071346f05d26692e843',
  ],
  [
    'composite (INT 1, INT 2)',
    encoder(INT, INT),
    [1, 2],
    undefined,
    hexBytes('01000000 02000000'),
    '34fb5c825de7ca4aea6e712f19d439c1da0c92c37b423936c5f618545ca4fa1f',
  ],
  [
    'nullable INT 1, single column',
    encoder(NULLABLE_INT),
    [1],
    undefined,
    hexBytes('01 01000000'),
    'b3844634762d8e075473fc1cd774d0f251c6512e27e67e43e7b9ae69efff56f3',
  ],
  [
    'nullable INT NULL, encoded number PK 10',
    encoder(NULLABLE_INT),
    [null],
    10,
    hexBytes('00 0000000000002440'),
    '5ea33b52c70829dfc2f432df7c3bd4f8505f9fe2d90c2f072ba32228c0515f26',
  ],
  [
    'nullable INT NULL, unsigned BIGINT PK 2^64-1',
    encoder(NULLABLE_INT),
    [null],
    2n ** 64n - 1n,
    hexBytes('00 ffffffffffffffff'),
    '9def0fa72f2e47121f76669bb34e840056e33b7cb205287c2e7b765bf6ff0a07',
  ],
  [
    'nullable VARCHAR ab, single column',
    encoder({ ...ASCII_4, nullable: true }),
    ['ab'],
    undefined,
    hexBytes('01 02000000 6162'),
    '50689cfad79bcb0617484629f2d4ea14e2547e22aef83bebda6bdf51e7b963d8',
  ],
];

for (const [name, encode, values, pk, frames, expected] of digestCases) {
  report(`${name} reference SHA-256`, sha256Hex(frames), expected);
  report(`${name} encoder`, hexOf(encode(values, pk)), expected);
}

const nullableDate = encoder({ mysqlType: 'DATE', nullable: true });
report(
  'nullable DATE 2000-01-01 digest of 01 cd2a0000',
  hexOf(nullableDate([10957], 0)),
  sha256Hex(hexBytes('01 cd2a0000'))
);
report(
  'nullable BIGINT -1 digest of 01 ffffffffffffffff',
  hexOf(encoder({ mysqlType: 'BIGINT', nullable: true })([-1n], 0)),
  sha256Hex(hexBytes('01 ffffffffffffffff'))
);

if (failures > 0) {
  console.error(`${String(failures)} check(s) failed`);
  process.exit(1);
}
console.log('all HASH fixtures match');

function writeBigIntLE(value: bigint, width: number): Buffer {
  const b = Buffer.alloc(width);
  let rest = BigInt.asUintN(8 * width, value);
  for (let i = 0; i < width; i++) {
    b[i] = Number(rest & 0xffn);
    rest >>= 8n;
  }
  return b;
}

function f64le(value: number): Buffer {
  const b = Buffer.alloc(8);
  b.writeDoubleLE(value, 0);
  return b;
}

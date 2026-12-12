import { assert, expect } from 'chai';
import { zstdDecompressSync } from 'node:zlib';

import { cellConvert } from '../../src/lib/engine/helpers/cell_convert';
import { toTableInfo } from '../../src/lib/engine/mvcc/catalog';
import { encodeRow, payloadJson } from '../../src/lib/engine/mvcc/values';
import { SQLDate } from '../../src/lib/types/sql_date';
import { SQLDateTime } from '../../src/lib/types/sql_datetime';
import { SQLTime } from '../../src/lib/types/sql_time';

import type { ColumnDef, TableDef } from '@dynamodb/mvcc-types';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { CellValue } from '../../src/lib/engine';

const MS_PER_DAY = 86400000;

function column(
  name: string,
  mysql_type: ColumnDef['mysql_type'],
  extra: Partial<ColumnDef> = {}
): ColumnDef {
  return {
    column_name: name,
    dynamodb_name: name.toLowerCase(),
    mysql_type,
    nullable: true,
    unsigned: false,
    auto_increment: false,
    length: null,
    precision: null,
    scale: null,
    fsp: null,
    charset: null,
    collation: null,
    default: { kind: 'none' },
    comment: '',
    ...extra,
  };
}

function table(columns: ColumnDef[]): TableDef {
  return {
    table_uuid: '00000000-0000-0000-0000-000000000000',
    name: 't',
    dynamodb_table: 't_gen',
    charset: 'utf8mb4',
    collation: 'utf8mb4_0900_bin',
    columns,
    indexes: [],
  };
}

function encodeOne(c: ColumnDef, value: unknown): AttributeValue {
  const item = encodeRow(table([c]), { [c.column_name]: value as CellValue });
  return item[c.dynamodb_name] as AttributeValue;
}

function convertedDateTime(columnName: string): CellValue {
  const c = column(columnName, 'DATETIME', { fsp: 0 });
  const engineColumn = toTableInfo(table([c])).column_list.find(
    (col) => col.name === columnName
  );
  if (engineColumn === undefined) {
    throw new Error(`engine column ${columnName} is missing`);
  }
  return cellConvert('2024-01-15 12:00:00', engineColumn, {
    strict: true,
    singleRow: true,
    ignore: false,
    timeZone: 'UTC',
  });
}

function nOf(attr: AttributeValue): number {
  expect(attr.N, 'expected N attribute').to.be.a('string');
  return Number(attr.N);
}

function expectAscending(values: number[]): void {
  for (let i = 1; i < values.length; i++) {
    expect(values[i - 1] as number).to.be.below(values[i] as number);
  }
}

function utcMs(y: number, m: number, d: number): number {
  return Date.UTC(y, m - 1, d);
}

describe('mvcc spec values: integer, BIT, DECIMAL, FLOAT, DOUBLE', function () {
  it('spec Column values: Integer is an exact N that preserves the value', function () {
    for (const type of [
      'TINYINT',
      'SMALLINT',
      'MEDIUMINT',
      'INT',
      'BIGINT',
    ] as const) {
      const attr = encodeOne(column('c', type), 42);
      assert.equal(attr.N, '42', type);
    }
  });

  it('spec Column values: Integer is exact for the largest safe integer, with no rounding in the N string', function () {
    const attr = encodeOne(column('c', 'BIGINT'), '9007199254740993');
    assert.equal(attr.N, '9007199254740993');
  });

  it('spec Column values: Integer negative values are exact N', function () {
    assert.equal(encodeOne(column('c', 'INT'), -7).N, '-7');
  });

  it('spec Column values: BIT is an exact N', function () {
    const attr = encodeOne(
      column('c', 'BIT', { length: 8 }),
      Buffer.from([0x0f])
    );
    assert.equal(attr.N, '15');
  });

  it('spec Column values: DECIMAL is an exact N at the declared scale', function () {
    const attr = encodeOne(
      column('c', 'DECIMAL', { precision: 10, scale: 2 }),
      '12.34'
    );
    assert.equal(attr.N, '12.34');
  });

  it('spec Column values: DECIMAL with trailing fraction zeros keeps the exact value', function () {
    assert.equal(
      nOf(
        encodeOne(column('c', 'DECIMAL', { precision: 10, scale: 2 }), '1.5')
      ),
      1.5
    );
  });

  it('spec Column values: DECIMAL rejects a value whose scale exceeds the declared scale', function () {
    expect(() =>
      encodeOne(column('c', 'DECIMAL', { precision: 10, scale: 2 }), '1.234')
    ).to.throw();
  });

  it('spec Column values: FLOAT is an N that preserves the binary32 value', function () {
    const attr = encodeOne(column('c', 'FLOAT'), 0.1);
    assert.equal(nOf(attr), Math.fround(0.1));
  });

  it('spec Column values: DOUBLE in the native N range is an N that round-trips to the same binary64', function () {
    const values = [1.5, -2.25, 0.1, 123456789.123];
    for (const value of values) {
      const attr = encodeOne(column('c', 'DOUBLE'), value);
      assert.isDefined(attr.N, String(value));
      assert.equal(nOf(attr), value);
    }
  });

  it('spec Column values: DOUBLE zero is an N', function () {
    assert.isDefined(encodeOne(column('c', 'DOUBLE'), 0).N);
  });

  it('spec Column values: DOUBLE outside the native N range is a B value, not an N', function () {
    const attr = encodeOne(column('c', 'DOUBLE'), 1e200);
    assert.isDefined(attr.B);
    assert.isUndefined(attr.N);
  });

  it('spec Column values: DOUBLE nonzero underflow below the N range is a B value', function () {
    const attr = encodeOne(column('c', 'DOUBLE'), 5e-324);
    assert.isDefined(attr.B);
    assert.isUndefined(attr.N);
  });

  it('spec Column values: DOUBLE B values are 8 bytes and order like the numeric values they encode', function () {
    const values = [-1e200, -1e-200, 1e-200, 1e200];
    const encoded = values.map((value) => {
      const attr = encodeOne(column('c', 'DOUBLE'), value);
      expect(attr.B, `B for ${value}`).to.not.equal(undefined);
      return Buffer.from(attr.B as Uint8Array);
    });
    for (const bytes of encoded) {
      assert.equal(bytes.length, 8);
    }
    for (let i = 1; i < encoded.length; i++) {
      assert.isTrue(
        Buffer.compare(encoded[i - 1] as Buffer, encoded[i] as Buffer) < 0,
        `B values for ${values[i - 1]} and ${values[i]} must order ascending`
      );
    }
  });

  it('spec Column values: NaN and infinity are rejected for DOUBLE', function () {
    expect(() => encodeOne(column('c', 'DOUBLE'), Number.NaN)).to.throw();
    expect(() =>
      encodeOne(column('c', 'DOUBLE'), Number.POSITIVE_INFINITY)
    ).to.throw();
  });
});

describe('mvcc spec values: character, binary and JSON', function () {
  it('spec Column values: CHAR, VARCHAR and TEXT are raw S with no padding', function () {
    for (const type of ['CHAR', 'VARCHAR', 'TEXT'] as const) {
      const attr = encodeOne(column('c', type, { length: 10 }), 'ab  ');
      assert.equal(attr.S, 'ab  ', type);
    }
  });

  it('spec Column values: BINARY, VARBINARY and BLOB are raw B bytes', function () {
    for (const type of ['BINARY', 'VARBINARY', 'BLOB'] as const) {
      const attr = encodeOne(
        column('c', type, { length: 4 }),
        Buffer.from([0, 1, 255])
      );
      assert.deepEqual(
        Buffer.from(attr.B as Uint8Array),
        Buffer.from([0, 1, 255]),
        type
      );
    }
  });

  it('spec Column values: empty binary is an empty B, which differs from SQL NULL', function () {
    const attr = encodeOne(column('c', 'BLOB'), Buffer.alloc(0));
    assert.isDefined(attr.B);
    assert.equal(Buffer.from(attr.B as Uint8Array).length, 0);
    assert.isUndefined(attr.NULL);
  });

  it('spec Column values: JSON is zstd-compressed UTF-8 JSON in B that decompresses to the original text', function () {
    const text =
      '{"active":true,"tags":["new","paid"],"quantity":2,"note":null}';
    const attr = encodeOne(column('c', 'JSON'), text);
    assert.isDefined(attr.B);
    assert.equal(
      zstdDecompressSync(Buffer.from(attr.B as Uint8Array)).toString('utf8'),
      text
    );
  });

  it('spec Column values: JSON null is compressed JSON, not native NULL', function () {
    const attr = encodeOne(column('c', 'JSON'), 'null');
    assert.isDefined(attr.B);
    assert.isUndefined(attr.NULL);
    assert.equal(
      zstdDecompressSync(Buffer.from(attr.B as Uint8Array)).toString('utf8'),
      'null'
    );
  });

  it('spec Column values: SQL NULL is a native NULL attribute for every type', function () {
    for (const type of [
      'INT',
      'VARCHAR',
      'BLOB',
      'JSON',
      'DATETIME',
      'DOUBLE',
    ] as const) {
      const attr = encodeOne(column('c', type), null);
      assert.isTrue(attr.NULL === true, type);
    }
  });
});

describe('mvcc spec values: temporal N values', function () {
  it('spec Column values: DATE is N days since 1970-01-01', function () {
    const attr = encodeOne(
      column('c', 'DATE'),
      new SQLDate({ time: utcMs(2024, 1, 15) / 1000, timeZone: 'UTC' })
    );
    assert.equal(nOf(attr), utcMs(2024, 1, 15) / MS_PER_DAY);
  });

  it('spec Column values: DATE values order ascending by their calendar date', function () {
    const dates = [
      utcMs(1999, 12, 31),
      utcMs(2000, 1, 1),
      utcMs(2000, 2, 29),
      utcMs(2024, 6, 1),
    ];
    const values = dates.map((ms) =>
      nOf(
        encodeOne(
          column('c', 'DATE'),
          new SQLDate({ time: ms / 1000, timeZone: 'UTC' })
        )
      )
    );
    expectAscending(values);
  });

  it('spec Column values: DATETIME is N UTC epoch microseconds at the declared fsp', function () {
    const seconds = utcMs(2024, 1, 15) / 1000 + 13 * 3600 + 45 * 60 + 30;
    const attr = encodeOne(
      column('c', 'DATETIME', { fsp: 3 }),
      new SQLDateTime({
        time: seconds,
        fraction: 0.123,
        decimals: 3,
        timeZone: 'UTC',
      })
    );
    assert.equal(
      nOf(attr),
      (utcMs(2024, 1, 15) + (13 * 3600 + 45 * 60 + 30) * 1000 + 123) * 1000
    );
  });

  it('spec Column values: DATETIME stores the UTC calendar fields, not the session-zone instant', function () {
    const attr = encodeOne(
      column('c', 'DATETIME', { fsp: 0 }),
      convertedDateTime('c')
    );
    assert.equal(nOf(attr), (utcMs(2024, 1, 15) + 12 * 3600 * 1000) * 1000);
  });

  it('spec Column values: TIMESTAMP is N UTC epoch microseconds for the session-local input instant', function () {
    const attr = encodeOne(
      column('c', 'TIMESTAMP', { fsp: 0 }),
      new SQLDateTime({
        time: utcMs(2024, 1, 15) / 1000 + 12 * 3600,
        decimals: 0,
        timeZone: 'UTC',
      })
    );
    assert.equal(nOf(attr), (utcMs(2024, 1, 15) + 12 * 3600 * 1000) * 1000);
  });

  it('spec Column values: TIME is N signed duration microseconds, including negative durations', function () {
    const positive = encodeOne(
      column('c', 'TIME', { fsp: 0 }),
      new SQLTime({ time: 45000, decimals: 0 })
    );
    const negative = encodeOne(
      column('c', 'TIME', { fsp: 0 }),
      new SQLTime({ time: -45000, decimals: 0 })
    );
    assert.equal(nOf(positive), 45000 * 1000000);
    assert.equal(nOf(negative), -45000 * 1000000);
  });

  it('spec Column values: TIME permits hours above 23, up to the 3020399 second maximum magnitude', function () {
    const attr = encodeOne(
      column('c', 'TIME', { fsp: 0 }),
      new SQLTime({ time: 3020399, decimals: 0 })
    );
    assert.equal(nOf(attr), 3020399000000);
  });

  it('spec Column values: TIME zero is N 0', function () {
    assert.equal(
      nOf(
        encodeOne(
          column('c', 'TIME', { fsp: 0 }),
          new SQLTime({ time: 0, decimals: 0 })
        )
      ),
      0
    );
  });

  it('spec Column values: YEAR is N as the calendar year', function () {
    assert.equal(nOf(encodeOne(column('c', 'YEAR'), 2024)), 2024);
  });

  it('spec Column values: YEAR values order ascending by year', function () {
    expectAscending(
      [1901, 1999, 2000, 2155].map((year) =>
        nOf(encodeOne(column('c', 'YEAR'), year))
      )
    );
  });
});

describe('mvcc spec values: payload JSON', function () {
  it('spec Payload JSON: N values are exact JSON numbers, S values are strings, and NULL is null', function () {
    const item = encodeRow(
      table([
        column('i', 'INT'),
        column('s', 'VARCHAR', { length: 8 }),
        column('n', 'INT'),
      ]),
      { i: 7, s: 'hi', n: null }
    );
    assert.deepEqual(JSON.parse(payloadJson(item)), { i: 7, s: 'hi', n: null });
  });

  it('spec Payload JSON: BOOL values are JSON booleans', function () {
    const item: Record<string, AttributeValue> = { flag: { BOOL: true } };
    assert.deepEqual(JSON.parse(payloadJson(item)), { flag: true });
    assert.equal(payloadJson(item), '{"flag":true}');
  });

  it('spec Payload JSON: every B value is {"base64": padded base64}', function () {
    const item = encodeRow(table([column('b', 'BLOB')]), {
      b: Buffer.from([1, 2]),
    });
    assert.deepEqual(JSON.parse(payloadJson(item)), { b: { base64: 'AQI=' } });
  });

  it('spec Payload JSON: an empty B value is {"base64":""}, which differs from null', function () {
    const item = encodeRow(table([column('b', 'BLOB')]), {
      b: Buffer.alloc(0),
    });
    const values = JSON.parse(payloadJson(item));
    assert.deepEqual(values, { b: { base64: '' } });
    assert.notDeepEqual(values, { b: null });
  });

  it('spec Payload JSON: a binary DOUBLE B value appears as a base64 wrapper', function () {
    const item = encodeRow(table([column('d', 'DOUBLE')]), { d: 1e200 });
    const values = JSON.parse(payloadJson(item)) as Record<
      string,
      { base64: string }
    >;
    assert.equal(Buffer.from(values.d?.base64 ?? '', 'base64').length, 8);
  });

  it('spec Payload JSON: payloadJson output parses as JSON and keeps the N values exact', function () {
    const item = encodeRow(
      table([column('big', 'BIGINT'), column('s', 'VARCHAR', { length: 8 })]),
      { big: '9007199254740993', s: 'x' }
    );
    const parsed = JSON.parse(payloadJson(item)) as Record<string, unknown>;
    assert.equal(parsed.s, 'x');
    assert.match(payloadJson(item), /"big":9007199254740993/);
  });

  it('spec Payload JSON: payloadJson output is the parsed row as JSON with the value under its storage name', function () {
    const item = encodeRow(table([column('i', 'INT')]), { i: 1 });
    assert.deepEqual(JSON.parse(payloadJson(item)), { i: 1 });
  });

  it('spec Payload JSON: a BIGINT above 2^53 keeps its exact digits in payloadJson output', function () {
    const item = encodeRow(table([column('big', 'BIGINT')]), {
      big: '9007199254740993',
    });
    assert.include(payloadJson(item), '"big":9007199254740993');
  });
});

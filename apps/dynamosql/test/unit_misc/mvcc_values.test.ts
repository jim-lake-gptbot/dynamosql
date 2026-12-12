import { expect } from 'chai';
import { zstdDecompressSync } from 'node:zlib';

import { cellConvert } from '../../src/lib/engine/helpers/cell_convert';
import { toTableInfo } from '../../src/lib/engine/mvcc/catalog';
import { SQLDate } from '../../src/lib/types/sql_date';
import { SQLDateTime } from '../../src/lib/types/sql_datetime';
import { SQLTime } from '../../src/lib/types/sql_time';
import {
  decodeDecimalCoefficient,
  encodeRow,
  payloadJson,
} from '../../src/lib/engine/mvcc/values';

import type { ColumnDef, TableDef } from '@dynamodb/mvcc-types';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { CellValue } from '../../src/lib/engine';

function column(
  name: string,
  mysql_type: ColumnDef['mysql_type'],
  extra: Partial<ColumnDef> = {}
): ColumnDef {
  return {
    column_name: name,
    dynamodb_name: name,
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
    table_uuid: 'u',
    name: 't',
    dynamodb_table: 'P_t',
    charset: 'utf8mb4',
    collation: 'utf8mb4_0900_bin',
    columns,
    indexes: [],
  };
}

function encodeOne(c: ColumnDef, value: unknown): AttributeValue {
  const item = encodeRow(table([c]), { [c.column_name]: value as CellValue });
  return item[c.dynamodb_name] ?? { NULL: true };
}

describe('mvcc value encoding', () => {
  it('encodes integers and BIT as exact N', () => {
    expect(encodeOne(column('i', 'INT'), 42)).to.deep.equal({ N: '42' });
    expect(encodeOne(column('i', 'BIGINT'), -9007199254740993n)).to.deep.equal({
      N: '-9007199254740993',
    });
    expect(
      encodeOne(column('b', 'BIT'), Buffer.from([0x01, 0x00]))
    ).to.deep.equal({ N: '256' });
  });

  it('renders DECIMAL text at the declared scale', () => {
    const c = column('d', 'DECIMAL', { precision: 10, scale: 2 });
    expect(encodeOne(c, '12.34')).to.deep.equal({ N: '12.34' });
    expect(encodeOne(c, '1.50')).to.deep.equal({ N: '1.50' });
    expect(encodeOne(c, '-0.5')).to.deep.equal({ N: '-0.50' });
    expect(encodeOne(c, '0.00')).to.deep.equal({ N: '0.00' });
    expect(encodeOne(c, '-0.00')).to.deep.equal({ N: '0.00' });
  });

  it('keeps every digit of a wide DECIMAL in the payload', () => {
    const digits = '123456789012345678901234567890';
    const c = column('d', 'DECIMAL', { precision: 30, scale: 0 });
    const item = encodeRow(table([c]), { d: digits });
    const attr = item.d as { B: Uint8Array };
    expect(decodeDecimalCoefficient(attr.B)).to.equal(BigInt(digits));
  });

  it('rejects DECIMAL text with more fraction digits than the scale', () => {
    const c = column('d', 'DECIMAL', { precision: 10, scale: 1 });
    expect(() => encodeOne(c, '1.25')).to.throw();
  });

  it('rejects DECIMAL text with more integer digits than precision minus scale', () => {
    const c = column('d', 'DECIMAL', { precision: 5, scale: 2 });
    expect(() => encodeOne(c, '1234.5')).to.throw();
    expect(encodeOne(c, '999.99')).to.deep.equal({ N: '999.99' });
  });

  it('encodes FLOAT as N holding the binary32 value', () => {
    const attr = encodeOne(column('f', 'FLOAT'), 0.1);
    expect(Number(attr.N)).to.equal(Math.fround(0.1));
  });

  it('encodes DOUBLE in range as N', () => {
    expect(encodeOne(column('d', 'DOUBLE'), 1.5)).to.deep.equal({ N: '1.5' });
    expect(encodeOne(column('d', 'DOUBLE'), -2.25)).to.deep.equal({
      N: '-2.25',
    });
    expect(encodeOne(column('d', 'DOUBLE'), 0)).to.deep.equal({ N: '0' });
  });

  it('encodes DOUBLE far outside the N range as B', () => {
    const c = column('d', 'DOUBLE');
    expect(encodeOne(c, 1e300)).to.have.property('B');
    expect(encodeOne(c, 1e-300)).to.have.property('B');
  });

  it('keeps DOUBLE B-encoded values ordered', () => {
    const c = column('d', 'DOUBLE');
    const tiny = encodeOne(c, 1e-300);
    const tinier = encodeOne(c, 2e-300);
    expect(
      Buffer.compare(
        Buffer.from(tiny.B as Uint8Array),
        Buffer.from(tinier.B as Uint8Array)
      )
    ).to.be.below(0);
    const negative = encodeOne(c, -1e300);
    const big = encodeOne(c, 1e300);
    expect(
      Buffer.compare(
        Buffer.from(negative.B as Uint8Array),
        Buffer.from(big.B as Uint8Array)
      )
    ).to.be.below(0);
  });

  it('rejects non-finite DOUBLE values', () => {
    const c = column('d', 'DOUBLE');
    expect(() => encodeOne(c, Infinity)).to.throw();
    expect(() => encodeOne(c, NaN)).to.throw();
  });

  it('stores character and TEXT values as raw S with trailing spaces kept', () => {
    expect(encodeOne(column('s', 'VARCHAR'), 'ab  ')).to.deep.equal({
      S: 'ab  ',
    });
    expect(encodeOne(column('t', 'TEXT'), '')).to.deep.equal({ S: '' });
  });

  it('stores binary and BLOB values as raw B', () => {
    const bytes = Buffer.from([0, 1, 2]);
    expect(encodeOne(column('b', 'BLOB'), bytes)).to.have.property('B');
    expect(
      Buffer.from(
        (encodeOne(column('b', 'BLOB'), bytes) as { B: Uint8Array }).B
      )
    ).to.deep.equal(bytes);
  });

  it('keeps an empty B distinct from NULL in the payload', () => {
    const item = encodeRow(table([column('b', 'BINARY')]), {
      b: Buffer.alloc(0),
    });
    expect(JSON.parse(payloadJson(item))).to.deep.equal({ b: { base64: '' } });
    const nullItem = encodeRow(table([column('b', 'BINARY')]), { b: null });
    expect(JSON.parse(payloadJson(nullItem))).to.deep.equal({ b: null });
  });

  it('compresses JSON as zstd UTF-8 in B', () => {
    const attr = encodeOne(column('j', 'JSON'), '{"a":1}');
    const bytes = zstdDecompressSync(
      Buffer.from((attr as { B: Uint8Array }).B)
    );
    expect(bytes.toString('utf8')).to.equal('{"a":1}');
  });

  it('encodes DATE as days since 1970-01-01', () => {
    const c = column('d', 'DATE');
    const date = new SQLDate({
      time: Date.UTC(2024, 0, 15) / 1000,
      timeZone: 'UTC',
    });
    expect(Number(encodeOne(c, date).N)).to.equal(19737);
  });

  it('encodes DATETIME fractional seconds as microseconds at the column precision', () => {
    const c = column('dt', 'DATETIME', { fsp: 3 });
    const value = new SQLDateTime({ time: 1705314030.123, decimals: 3 });
    expect(Number(encodeOne(c, value).N)).to.equal(1705314030123000);
  });

  it('stores DATETIME calendar fields as UTC microseconds under a session time zone', () => {
    const c = column('dt', 'DATETIME', { fsp: 0 });
    const engineColumn = toTableInfo(table([c])).column_list.find(
      (col) => col.name === 'dt'
    );
    if (engineColumn === undefined) {
      throw new Error('engine column dt is missing');
    }
    const converted = cellConvert('2024-01-15 10:30:00', engineColumn, {
      strict: true,
      singleRow: true,
      ignore: false,
      timeZone: 'UTC',
    });
    expect(Number(encodeOne(c, converted).N)).to.equal(
      Date.UTC(2024, 0, 15, 10, 30, 0) * 1000
    );
  });

  it('stores TIMESTAMP as the instant regardless of the session time zone', () => {
    const c = column('ts', 'TIMESTAMP', { fsp: 0 });
    const engineColumn = toTableInfo(table([c])).column_list.find(
      (col) => col.name === 'ts'
    );
    if (engineColumn === undefined) {
      throw new Error('engine column ts is missing');
    }
    const converted = cellConvert('2024-01-15 10:30:00', engineColumn, {
      strict: true,
      singleRow: true,
      ignore: false,
      timeZone: '+05:00',
    });
    expect(Number(encodeOne(c, converted).N)).to.equal(
      Date.UTC(2024, 0, 15, 5, 30, 0) * 1000
    );
  });

  it('encodes TIMESTAMP as UTC epoch microseconds', () => {
    const c = column('ts', 'TIMESTAMP', { fsp: 0 });
    const value = new SQLDateTime({ time: 1705314030, decimals: 0 });
    expect(Number(encodeOne(c, value).N)).to.equal(1705314030000000);
  });

  it('encodes TIME as signed duration microseconds and allows hours above 23', () => {
    const c = column('t', 'TIME', { fsp: 3 });
    expect(
      Number(encodeOne(c, new SQLTime({ time: 45000.5, decimals: 1 })).N)
    ).to.equal(45000500000);
    expect(
      Number(encodeOne(c, new SQLTime({ time: -3020399, decimals: 0 })).N)
    ).to.equal(-3020399000000);
  });

  it('encodes YEAR as the calendar year', () => {
    expect(Number(encodeOne(column('y', 'YEAR'), 2024).N)).to.equal(2024);
  });

  it('stores SQL NULL as native NULL', () => {
    expect(encodeOne(column('i', 'INT'), null)).to.deep.equal({ NULL: true });
  });

  it('stores JSON null text as a value distinct from SQL NULL', () => {
    const c = column('j', 'JSON');
    expect(encodeOne(c, 'null')).to.have.property('B');
    expect(encodeOne(c, null)).to.deep.equal({ NULL: true });
  });

  it('converts encoded attributes to payload JSON values', () => {
    expect(
      JSON.parse(
        payloadJson({
          n: { N: '7' },
          s: { S: 'x' },
          b: { B: Buffer.from([0xff]) },
          z: { NULL: true },
        })
      )
    ).to.deep.equal({ n: 7, s: 'x', b: { base64: '/w==' }, z: null });
  });
});

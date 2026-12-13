import { COLLATIONS, FIELD_FLAGS } from '../../constants/mysql';
import { MAX_LONGBLOB_BYTES } from '../../constants/mysql_type';
import { Types } from '../../types';

const BLOB_WIRE_TYPES = new Set<Types>([
  Types.BLOB,
  Types.MEDIUM_BLOB,
  Types.LONG_BLOB,
]);

import type { FieldInfo } from '../../types';
import type { ColumnDef } from '../engine';

export function normalizeFloat<
  T extends { dataType: string; length?: number | null },
>(def: T): T {
  if (def.dataType.toUpperCase() !== 'FLOAT' || def.length == null) {
    return def;
  }
  const dataType = def.length <= 24 ? 'FLOAT' : 'DOUBLE';
  return { ...def, dataType, length: undefined };
}

export function precisionFields(
  dataType: string,
  definition: { length?: number | null; scale?: number | null }
): { precision: number | null; scale: number | null; fsp: number | null } {
  const fields = { precision: null, scale: null, fsp: null };
  if (dataType === 'DECIMAL' || dataType === 'NUMERIC') {
    return {
      ...fields,
      precision: definition.length ?? null,
      scale: definition.scale ?? 0,
    };
  }
  if (
    dataType === 'DATETIME' ||
    dataType === 'TIMESTAMP' ||
    dataType === 'TIME'
  ) {
    return { ...fields, fsp: definition.length ?? null };
  }
  return fields;
}

export function convertType(
  def: Partial<ColumnDef> & { computedTextWire?: Types | undefined }
): FieldInfo {
  let charsetNr = COLLATIONS.BINARY;
  let length = 0;
  let type: Types;
  let flags = 0;
  let decimals = 0;
  if (def.mysqlType ?? def.wireType) {
    switch (def.wireType ?? def.mysqlType) {
      case 'INT':
      case 'INTEGER':
        type = Types.LONG;
        length = 11;
        flags |= FIELD_FLAGS.BINARY;
        break;
      case 'TINYINT':
        type = Types.TINY;
        length = 4;
        break;
      case 'SMALLINT':
        type = Types.SHORT;
        length = 6;
        break;
      case 'MEDIUMINT':
        type = Types.INT24;
        length = 9;
        break;
      case 'BIGINT':
        type = Types.LONGLONG;
        length = 20;
        flags |= FIELD_FLAGS.BINARY;
        break;
      case 'DOUBLE':
      case 'REAL':
        type = Types.DOUBLE;
        length = 22;
        decimals = 31;
        break;
      case 'FLOAT':
        type = Types.FLOAT;
        length = 12;
        decimals = 31;
        break;
      case 'YEAR':
        type = Types.YEAR;
        length = 4;
        flags |= FIELD_FLAGS.UNSIGNED | FIELD_FLAGS.ZEROFILL;
        break;
      case 'VARCHAR':
        type = Types.VAR_STRING;
        charsetNr = COLLATIONS.UTF8MB4_GENERAL_CI;
        break;
      case 'CHAR':
      case 'ENUM':
      case 'SET':
        type = Types.STRING;
        charsetNr = COLLATIONS.UTF8MB4_GENERAL_CI;
        break;
      case 'TIMESTAMP':
        type = Types.TIMESTAMP;
        flags |= FIELD_FLAGS.BINARY;
        break;
      case 'DATETIME':
        type = Types.DATETIME;
        flags |= FIELD_FLAGS.BINARY;
        break;
      case 'DATE':
        type = Types.DATE;
        flags |= FIELD_FLAGS.BINARY;
        break;
      case 'TIME':
        type = Types.TIME;
        flags |= FIELD_FLAGS.BINARY;
        break;
      case 'DECIMAL':
      case 'NUMERIC':
        type = Types.NEWDECIMAL;
        flags |= FIELD_FLAGS.BINARY;
        break;
      case 'NULL':
        type = Types.NULL;
        break;
      case 'BOOL':
      case 'BOOLEAN':
        type = Types.TINY;
        length = 1;
        break;
      case 'BIT':
        type = Types.BIT;
        flags |= FIELD_FLAGS.UNSIGNED;
        break;
      case 'TINYTEXT':
        type = Types.BLOB;
        charsetNr = COLLATIONS.UTF8MB4_GENERAL_CI;
        length = 1020;
        break;
      case 'TEXT':
        type = Types.BLOB;
        charsetNr = COLLATIONS.UTF8MB4_GENERAL_CI;
        length = 262140;
        break;
      case 'MEDIUMTEXT':
        type = Types.BLOB;
        charsetNr = COLLATIONS.UTF8MB4_GENERAL_CI;
        length = 67108860;
        break;
      case 'LONGTEXT':
        type = Types.BLOB;
        charsetNr = COLLATIONS.UTF8MB4_GENERAL_CI;
        length = 4294967295;
        break;
      case 'TINYBLOB':
        type = Types.BLOB;
        length = 255;
        flags |= FIELD_FLAGS.BINARY | FIELD_FLAGS.BLOB;
        break;
      case 'BLOB':
        type = Types.BLOB;
        length = 65535;
        flags |= FIELD_FLAGS.BINARY | FIELD_FLAGS.BLOB;
        break;
      case 'MEDIUMBLOB':
        type = Types.BLOB;
        length = 16777215;
        flags |= FIELD_FLAGS.BINARY | FIELD_FLAGS.BLOB;
        break;
      case 'LONGBLOB':
        type = Types.BLOB;
        length = 4294967295;
        flags |= FIELD_FLAGS.BINARY | FIELD_FLAGS.BLOB;
        break;
      case 'JSON':
        type = Types.JSON;
        charsetNr = COLLATIONS.UTF8MB4_GENERAL_CI;
        length = 4294967295;
        break;
      default:
        type = Types.VAR_STRING;
        break;
    }
  } else {
    type = Types.VAR_STRING;
    charsetNr = COLLATIONS.UTF8MB4_GENERAL_CI;
    length = 255;
  }

  if (def.length !== undefined) {
    const isCharType = def.mysqlType === 'CHAR' || def.mysqlType === 'VARCHAR';
    length =
      isCharType && def.computedTextWire === undefined
        ? def.length * 4
        : def.length;
  }
  if (def.computedTextWire !== undefined) {
    type = def.computedTextWire;
  }
  if (
    def.computedTextWire !== undefined &&
    BLOB_WIRE_TYPES.has(type) &&
    def.length !== undefined
  ) {
    length = Math.min(def.length * 4, MAX_LONGBLOB_BYTES);
  }
  if (def.nullable === false) {
    flags |= FIELD_FLAGS.NOT_NULL;
  }
  if (type === Types.NEWDECIMAL && def.scale !== undefined) {
    decimals = def.scale;
  }
  if (
    type === Types.NEWDECIMAL &&
    def.precision !== undefined &&
    def.scale !== undefined
  ) {
    length = def.precision + 1 + (def.scale > 0 ? 1 : 0);
  }
  if (
    def.fsp !== undefined &&
    (type === Types.TIME || type === Types.DATETIME)
  ) {
    decimals = def.fsp;
  }

  return {
    catalog: 'def',
    db: '',
    table: '',
    orgTable: '',
    name: '',
    orgName: '',
    charsetNr,
    length,
    type,
    flags,
    decimals,
    zerofill: false,
    protocol41: true,
  };
}

export function unsignedSuffix(def: {
  mysqlType: string;
  unsigned?: boolean;
}): string {
  return def.unsigned && def.mysqlType !== 'YEAR' ? ' unsigned' : '';
}

export function memberColumnType(typeName: string, members: string[]): string {
  return `${typeName}(${members.map((member) => `'${member}'`).join(',')})`;
}

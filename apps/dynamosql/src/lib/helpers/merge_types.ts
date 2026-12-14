import {
  FAMILY_BY_MYSQL_TYPE,
  INTEGER_COLUMN_LENGTH,
  INTEGER_RANK,
  MAX_DECIMAL_PRECISION,
  MAX_JSON_BYTES,
  MAX_LONGBLOB_BYTES,
  NOT_FIXED_DEC,
  NUMERIC_FAMILIES,
  NUMERIC_TEXT_TYPES,
  TEMPORAL_FAMILIES,
  TEMPORAL_TEXT_CHARS,
} from '@/constants/mysql_type';
import type { Family } from '@/constants/mysql_type';

import type { MysqlTypeInfo } from '../expression/mysql_type';
import type { MysqlType } from '../types/value_type';

const MAX_DOUBLE_TEXT_CHARS = 22;
const INTEGER_PRECISION: Partial<Record<MysqlType, number>> = {
  INT: 10,
  BIGINT: 19,
};

export function decimalPrecision(info: MysqlTypeInfo): number | undefined {
  return info.type === 'DECIMAL' || info.precision !== undefined
    ? info.precision
    : INTEGER_PRECISION[info.type];
}

export function integerInfo(
  length: number | undefined,
  unsigned?: boolean,
  isLiteral = false
): MysqlTypeInfo {
  const fits = length !== undefined && length <= (isLiteral ? 9 : 11);
  return fits
    ? { type: 'INT', length, unsigned, wireType: 'BIGINT' }
    : { type: 'BIGINT', length, unsigned };
}

export function integerDigits(info: MysqlTypeInfo): number | undefined {
  if (info.type === 'DECIMAL') {
    return info.precision;
  }
  const length = info.length ?? INTEGER_COLUMN_LENGTH[info.type];
  if (length === undefined) {
    return decimalPrecision(info);
  }
  return info.unsigned ? length : length - 1;
}

export function widestIntegerType(infos: (MysqlTypeInfo | null)[]): MysqlType {
  const ranks = infos.map((info) => {
    const wire = info ? (info.wireType ?? info.type) : 'BIGINT';
    return INTEGER_RANK.includes(wire) ? INTEGER_RANK.indexOf(wire) : 4;
  });
  return INTEGER_RANK[Math.max(...ranks)] ?? 'BIGINT';
}

export function concatPartLength(
  info: MysqlTypeInfo | null
): number | undefined {
  if (info?.type === 'NULL') {
    return 0;
  }
  if (info?.type === 'DOUBLE') {
    return MAX_DOUBLE_TEXT_CHARS * 4;
  }
  if (info?.type === 'DECIMAL' && info.precision !== undefined) {
    const point = (info.scale ?? 0) > 0 ? 1 : 0;
    return (info.precision + point + 1) * 4;
  }
  const temporalChars = info ? TEMPORAL_TEXT_CHARS[info.type] : undefined;
  if (info && temporalChars !== undefined) {
    const fsp = info.scale ?? 0;
    return (temporalChars + (fsp > 0 ? fsp + 1 : 0)) * 4;
  }
  if (info?.length === undefined) {
    return undefined;
  }
  return NUMERIC_TEXT_TYPES.has(info.type) ? info.length * 4 : info.length;
}

export function mergeTypes(
  infos: (MysqlTypeInfo | null)[],
  isFieldTyped = false
): MysqlTypeInfo | null {
  const values = infos.filter((info) => info?.type !== 'NULL');
  const families = values.map((info) =>
    info ? FAMILY_BY_MYSQL_TYPE[info.type] : undefined
  );
  if (!families.every((f): f is Family => f !== undefined)) {
    return null;
  }
  const known = values.filter((info): info is MysqlTypeInfo => info !== null);
  if (families.length === 0) {
    return { type: 'NULL' };
  }
  if (families.includes('json')) {
    return families.every((f) => f === 'json')
      ? { type: 'JSON', length: MAX_JSON_BYTES }
      : { type: 'LONGTEXT', length: MAX_LONGBLOB_BYTES };
  }
  if (families.includes('binary')) {
    const blobs = known.filter(
      (info) =>
        FAMILY_BY_MYSQL_TYPE[info.type] === 'text' ||
        (FAMILY_BY_MYSQL_TYPE[info.type] === 'binary' &&
          info.type !== 'VARBINARY' &&
          info.type !== 'BINARY')
    );
    if (blobs.length > 0) {
      return {
        type: 'LONGBLOB',
        length: Math.max(...blobs.map((info) => info.length ?? 0)),
        wireType: 'BLOB',
      };
    }
    const length = Math.max(
      0,
      ...known.map((info) => {
        const family = FAMILY_BY_MYSQL_TYPE[info.type];
        const bytes = concatPartLength(info) ?? 0;
        return family &&
          (NUMERIC_FAMILIES.has(family) || TEMPORAL_FAMILIES.has(family))
          ? bytes / 4
          : bytes;
      })
    );
    return { type: 'VARBINARY', length };
  }
  if (families.includes('text')) {
    const isBlobWire = known.some((info) => info.wireType === 'TEXT');
    return {
      type: 'LONGTEXT',
      length: MAX_LONGBLOB_BYTES,
      wireType: isBlobWire ? 'TEXT' : undefined,
    };
  }
  if (families.every((f) => NUMERIC_FAMILIES.has(f))) {
    if (families.includes('double')) {
      return { type: 'DOUBLE' };
    }
    const isMixedSign =
      known.some((info) => info.unsigned && info.type === 'BIGINT') &&
      known.some((info) => !info.unsigned);
    if (families.includes('decimal') || isMixedSign) {
      const hasDerivedNull = infos.some((info) => info?.derivedNull);
      const intDigits = Math.max(
        1,
        ...known.map((info) => (integerDigits(info) ?? 0) - (info.scale ?? 0))
      );
      const scale = hasDerivedNull
        ? NOT_FIXED_DEC
        : Math.max(0, ...known.map((info) => info.scale ?? 0));
      return {
        type: 'DECIMAL',
        precision: Math.min(MAX_DECIMAL_PRECISION, intDigits + scale),
        scale,
        unsigned: known.every((info) => info.unsigned) || undefined,
      };
    }
    const length = Math.max(0, ...known.map((info) => info.length ?? 0));
    const unsigned = known.every((info) => info.unsigned) || undefined;
    if (families.includes('bigint') || families.includes('int')) {
      const wire = widestIntegerType(known);
      if (isFieldTyped) {
        const isMixedUnsigned =
          known.some((info) => info.unsigned) &&
          known.some((info) => !info.unsigned);
        return {
          type: isMixedUnsigned ? 'BIGINT' : wire,
          length,
          unsigned: isMixedUnsigned ? undefined : unsigned,
        };
      }
      const info = integerInfo(length, unsigned);
      return { ...info, wireType: wire === info.type ? undefined : wire };
    }
    return { type: families.every((f) => f === 'year') ? 'YEAR' : 'TINYINT' };
  }
  if (families.every((f) => TEMPORAL_FAMILIES.has(f))) {
    const scale = Math.max(0, ...known.map((info) => info.scale ?? 0));
    if (families.every((f) => f === 'time')) {
      return { type: 'TIME', scale };
    }
    return families.every((f) => f === 'date')
      ? { type: 'DATE' }
      : { type: 'DATETIME', scale };
  }
  const hasVarchar = families.some((f) => f === 'varchar' || f === 'binary');
  const mixesNumericAndTemporal =
    families.some((f) => NUMERIC_FAMILIES.has(f)) &&
    families.some((f) => TEMPORAL_FAMILIES.has(f));
  const length = Math.max(
    0,
    ...known.map((info) => concatPartLength(info) ?? 0)
  );
  return {
    type: hasVarchar || mixesNumericAndTemporal ? 'VARCHAR' : 'CHAR',
    length,
  };
}

import { createConvertKey } from './convert_key';
import { createConvertKeyNullable } from './convert_key_nullable';
import { decimalFromValue } from './exact_decimal';
import { isWideKeyColumn } from './key_type_convert';

import type { ColumnDef } from '../engine';
import type { MysqlValue } from '../types/value_type';
import type { ConvertKeyFunction } from './convert_key';
import type { ConvertKeyNullableFunction } from './convert_key_nullable';
import type { HashUniqueKeyType, HashUniqueKeyValue } from './hash_unique_index';

function keyPart(
  column: ColumnDef,
  typeList: HashUniqueKeyType[]
): (value: unknown) => HashUniqueKeyValue | null {
  if (isWideKeyColumn(column)) {
    const precision = column.precision ?? 10;
    const scale = column.scale ?? 0;
    return (value) =>
      value === null
        ? null
        : decimalFromValue(value as MysqlValue, precision, scale, false)
            .coefficient;
  }
  const convert = createConvertKeyNullable([column], typeList);
  return (value) => convert([value])[0] ?? null;
}

export function createKeyConverter(
  columns: ColumnDef[],
  types: HashUniqueKeyType[]
): ConvertKeyFunction {
  if (!columns.some(isWideKeyColumn)) {
    return createConvertKey(columns, types);
  }
  const parts = columns.map((column, i) =>
    keyPart(column, types.slice(i, i + 1))
  );
  return (values) =>
    parts.map((part, i) => part(values[i]) as HashUniqueKeyValue);
}

export function createKeyConverterNullable(
  columns: ColumnDef[],
  types: HashUniqueKeyType[]
): ConvertKeyNullableFunction {
  if (!columns.some(isWideKeyColumn)) {
    return createConvertKeyNullable(columns, types);
  }
  const parts = columns.map((column, i) =>
    keyPart(column, types.slice(i, i + 1))
  );
  return (values) => parts.map((part, i) => part(values[i]));
}

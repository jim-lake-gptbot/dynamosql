import { MAX_NARROW_PRECISION } from './exact_decimal';

import type { ColumnDef } from '../engine';
import type {
  HashUniqueKeyType,
  HashUniquePrimaryKeyType,
} from './hash_unique_index';

export function isWideKeyColumn(
  column: Pick<ColumnDef, 'mysqlType'> & { precision?: number | null }
): boolean {
  return (
    (column.mysqlType === 'DECIMAL' || column.mysqlType === 'NUMERIC') &&
    (column.precision ?? 10) > MAX_NARROW_PRECISION
  );
}

export function getPrimaryKeyType(
  keyTypes: HashUniqueKeyType[]
): HashUniquePrimaryKeyType {
  const [only] = keyTypes;
  return keyTypes.length === 1 && (only === 'bigint' || only === 'number')
    ? only
    : 'string';
}

export function getKeyTypes(columns: ColumnDef[]): HashUniqueKeyType[] {
  return columns.map((column): HashUniqueKeyType => {
    if (isWideKeyColumn(column)) {
      return 'bigint';
    }
    switch (column.mysqlType) {
      case 'BIGINT':
        return 'bigint';
      case 'BOOL':
      case 'BOOLEAN':
      case 'TINYINT':
      case 'SMALLINT':
      case 'MEDIUMINT':
      case 'INT':
      case 'INTEGER':
      case 'YEAR':
      case 'DECIMAL':
      case 'NUMERIC':
      case 'DOUBLE':
      case 'FLOAT':
      case 'REAL':
      case 'DATE':
      case 'DATETIME':
      case 'TIMESTAMP':
      case 'TIME':
        return 'number';
      case 'BINARY':
      case 'VARBINARY':
      case 'TINYBLOB':
      case 'BLOB':
      case 'MEDIUMBLOB':
      case 'LONGBLOB':
        return 'buffer';
      default:
        return 'string';
    }
  });
}

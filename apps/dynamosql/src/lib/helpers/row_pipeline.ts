import { FAMILY_BY_MYSQL_TYPE, INTEGER_FAMILIES } from '@/constants/mysql_type';

import { getExprCollation } from '../expression/collation';
import { getExprMysqlType } from '../expression/mysql_type';

import { createConvertKeyNullable } from './convert_key_nullable';
import { createHashDistinctMakeKey } from './hash_distinct_index';
import { getKeyTypes } from './key_type_convert';

import type { ColumnDef } from '../engine';
import type { EvaluationState } from '../expression';
import type { SourceRow } from '../handler_types';
import type { QueryColumn } from './query_columns';
import type { Limit } from 'node-sql-parser/build/mysql';

export function columnDefs(
  queryColumns: QueryColumn[],
  state: EvaluationState
): ColumnDef[] {
  return queryColumns.map((column) => {
    const typeInfo = getExprMysqlType(column.expr, state);
    return {
      name: column.result.name ?? '',
      mysqlType: typeInfo.type,
      wireType: typeInfo.wireType,
      length: typeInfo.length,
      precision: typeInfo.precision,
      scale: typeInfo.scale,
      collation:
        column.result.collation ?? getExprCollation(column.expr, state),
    };
  });
}

export async function* dedupRows<T extends SourceRow>(
  iter: AsyncIterable<T[]>,
  columns: ColumnDef[]
): AsyncIterableIterator<T[]> {
  const keyColumns = columns.map((column) => {
    const family = FAMILY_BY_MYSQL_TYPE[column.mysqlType];
    return family !== undefined && INTEGER_FAMILIES.has(family)
      ? { ...column, mysqlType: 'BIGINT' as const }
      : column;
  });
  const keyTypes = getKeyTypes(keyColumns);
  const convertKey = createConvertKeyNullable(keyColumns, keyTypes);
  const makeKey = createHashDistinctMakeKey(keyTypes);
  const seen = new Set<string>();
  for await (const batch of iter) {
    const kept = batch.filter((row) => {
      const key = makeKey(convertKey(row.result ?? []));
      if (seen.has(key)) {
        return false;
      }
      seen.add(key);
      return true;
    });
    if (kept.length > 0) {
      yield kept;
    }
  }
}

export async function* makeLimit(
  iter: AsyncIterable<SourceRow[]>,
  limit: Limit
): AsyncIterableIterator<SourceRow[]> {
  let skip_count = 0;
  let send_count: number;
  if (limit.seperator === 'offset') {
    const offsetValue = limit.value[1];
    const limitValue = limit.value[0];
    skip_count = offsetValue ? offsetValue.value : 0;
    send_count = limitValue ? limitValue.value : 0;
  } else if (limit.value.length > 1) {
    const offsetValue = limit.value[0];
    const limitValue = limit.value[1];
    skip_count = offsetValue ? offsetValue.value : 0;
    send_count = limitValue ? limitValue.value : 0;
  } else {
    const limitValue = limit.value[0];
    send_count = limitValue ? limitValue.value : 0;
  }
  for await (const batch of iter) {
    if (skip_count >= batch.length) {
      skip_count -= batch.length;
    } else {
      if (skip_count > 0) {
        batch.splice(0, skip_count);
        skip_count = 0;
      }
      if (send_count >= batch.length) {
        send_count -= batch.length;
      } else {
        batch.length = send_count;
        send_count = 0;
      }
      yield batch;
      if (send_count === 0) {
        break;
      }
    }
  }
}

import { logger } from '@dynamosql/shared';

import { COLLATIONS } from '@/constants/mysql';
import { SQLError } from '@/error';
import { ensureDynamodb } from '@/lib/engine/helpers/ensure_dynamodb';
import { planNativeRead } from '@/lib/helpers/convert_dynamo_expression/convert_filter';
import { countReads, tableIoFor } from '@/lib/perf';
import { SQLJson } from '@/lib/types/sql_json';
import type { ItemRecord } from '@/tools/dynamodb';
import { valueToNative } from '@/tools/dynamodb_helper';

import { ROW_KEY } from '../index';

import { getKeyColumns } from './ddl';
import { baseKeyNames, encodeRowKey, keySchema } from './row_key';

import type {
  FromJoin,
  RowListParams,
  RowListResult,
  QueryTableInfo,
  QueryColumnInfo,
  Row,
  ColumnDef,
} from '..';

const RAW_COLLATION = COLLATIONS.UTF8MB4_0900_BIN;

export async function getRowList(
  params: RowListParams
): Promise<RowListResult> {
  ensureDynamodb(params);
  const sourceMap: RowListResult['sourceMap'] = new Map();
  const tableInfoMap: RowListResult['tableInfoMap'] = new Map();
  const tasks = params.list.map(async (from) => {
    const { resultIter, tableInfo } = await _getFromTable({ ...params, from });
    const stats = tableIoFor(
      from.db ?? params.session.getCurrentDatabase(),
      from.table,
      'RAW'
    );
    sourceMap.set(from, countReads(resultIter, stats));
    tableInfoMap.set(from, tableInfo);
  });
  await Promise.all(tasks);
  return { sourceMap, tableInfoMap, orderMap: new Map() };
}
interface InteralGetResult {
  resultIter: AsyncIterable<Row[]>;
  tableInfo: QueryTableInfo;
}
async function _getFromTable(
  params: RowListParams & { from: FromJoin }
): Promise<InteralGetResult> {
  ensureDynamodb(params);
  const {
    dynamodb,
    session,
    signal,
    from,
    where,
    requestSets,
    requestAll,
    columnRefMap,
    subqueryValues,
    nullableFroms,
    rowKeyFroms,
  } = params;
  const { table } = from;
  const isRequestAll = requestAll.get(from) ?? false;
  const is_row_key = rowKeyFroms?.has(from) === true;
  let access = '';
  try {
    const table_info =
      (await dynamodb.getTableCached(table, signal)).Table ?? {};
    const key_names = is_row_key ? baseKeyNames(table_info) : [];
    const requestSet = new Set(requestSets.get(from) ?? []);
    if (requestSet.size > 0) {
      for (const name of key_names) {
        requestSet.add(name);
      }
    }
    const request_columns = [...requestSet];
    const projection =
      isRequestAll || request_columns.length === 0
        ? undefined
        : request_columns;
    // Don't push down WHERE clause for tables that can be null-padded by an outer join
    // The WHERE clause must be applied after the join
    const is_left_join = from.join ? from.join.indexOf('LEFT') >= 0 : false;
    const is_nullable = nullableFroms?.has(from) === true;
    const key_attrs = keySchema(table_info);
    const hash_name = table_info.KeySchema?.find(
      (key) => key.KeyType === 'HASH'
    )?.AttributeName;
    const range_name = table_info.KeySchema?.find(
      (key) => key.KeyType === 'RANGE'
    )?.AttributeName;
    const plan = planNativeRead({
      where: where && !is_left_join && !is_nullable ? where : null,
      hash: key_attrs.find((key) => key.name === hash_name),
      range: key_attrs.find((key) => key.name === range_name),
      projection,
      context: { session, signal, from, columnRefMap, subqueryValues },
    });
    access = `${plan.mode} ${table}`;
    const iter =
      plan.mode === 'get'
        ? (async function* () {
            const item = await dynamodb.getItem(
              {
                table,
                key: plan.key,
                projection: plan.projection,
                names: plan.names,
              },
              signal
            );
            if (item) {
              yield [item];
            }
          })()
        : plan.mode === 'query'
          ? dynamodb.queryIter({
              table,
              keyCondition: plan.keyCondition,
              filter: plan.filter,
              projection: plan.projection,
              names: plan.names,
              values: plan.values,
              signal,
            })
          : dynamodb.scanIter({
              table,
              filter: plan.filter,
              projection: plan.projection,
              names: plan.names,
              values: plan.values,
              signal,
            });
    const key_columns = getKeyColumns(table_info);
    let columns: QueryColumnInfo[] = [];
    let first_values: ItemRecord[] | undefined;
    if (isRequestAll) {
      const first_batch = await iter.next();
      if (!first_batch.done) {
        first_values = first_batch.value;
        const response_map = new Map<string, QueryColumnInfo>(
          key_columns.map(({ name }) => [
            name,
            { name, name_lc: name.toLowerCase(), collation: RAW_COLLATION },
          ])
        );
        for (const result of first_batch.value) {
          for (const name in result) {
            const old = response_map.get(name);
            if (!old) {
              response_map.set(name, {
                name,
                name_lc: name.toLowerCase(),
                collation: RAW_COLLATION,
              });
            }
          }
        }
        columns = [...response_map.values()];
      }
    } else {
      columns = request_columns.map((name) => ({
        name,
        name_lc: name.toLowerCase(),
        collation: RAW_COLLATION,
      }));
    }
    async function* _makeIter(): AsyncIterable<Row[]> {
      try {
        if (first_values !== undefined) {
          yield _toRows(
            first_values,
            key_columns,
            is_row_key ? key_names : undefined
          );
        }
        for await (const batch of iter) {
          signal.throwIfAborted();
          yield _toRows(batch, key_columns, is_row_key ? key_names : undefined);
        }
      } catch (err: unknown) {
        throw _fixErr(err, table, access);
      }
    }
    columns = columns.map((column) => {
      const key = key_columns.find((k) => k.name === column.name);
      return key
        ? {
            ...column,
            mysqlType: key.mysqlType,
            length: key.length,
            nullable: false,
          }
        : column;
    });
    return {
      resultIter: _makeIter(),
      tableInfo: { isCaseSensitive: true, is_open: true, columns },
    };
  } catch (err: unknown) {
    throw _fixErr(err, table, access);
  }
}
function _toRows(
  items: ItemRecord[],
  key_columns: ColumnDef[],
  row_key_names: string[] | undefined
): Row[] {
  return items.map((item) => {
    const row: Row = {};
    if (row_key_names) {
      row[ROW_KEY] = encodeRowKey(row_key_names, item);
    }
    for (const [name, attr] of Object.entries(item)) {
      const key_column = key_columns.find((column) => column.name === name);
      if (key_column && attr.N !== undefined) {
        row[name] = Number(attr.N);
      } else if (key_column && attr.B !== undefined) {
        row[name] = Buffer.from(attr.B);
      } else if (key_column) {
        row[name] = attr.S ?? null;
      } else if (attr.NULL) {
        row[name] = null;
      } else {
        const node =
          attr.B !== undefined
            ? Buffer.from(attr.B).toJSON()
            : valueToNative(attr);
        row[name] = new SQLJson(node);
      }
    }
    return row;
  });
}
function _fixErr(err: unknown, table: string, access: string) {
  if (err instanceof Error && err.message === 'resource_not_found') {
    return new SQLError({ err: 'table_not_found', args: [table] });
  }
  logger.error('raw_engine.getRowList err:', err, access);
  return err;
}

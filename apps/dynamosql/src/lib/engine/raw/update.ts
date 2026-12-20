import { logger } from '@dynamosql/shared';

import { NoSingleOperationError } from '@/error';
import { createExpressionBuilder } from '@/lib/helpers/convert_dynamo_expression/builder';
import { convertConjuncts } from '@/lib/helpers/convert_dynamo_expression/convert_condition';
import { convertUpdate } from '@/lib/helpers/convert_dynamo_expression/convert_update';
import { extractKey } from '@/lib/helpers/convert_dynamo_expression/extract_key';
import { tableIoFor } from '@/lib/perf';
import type { SetRowByKeys } from '@/tools/dynamodb';

import { toJsonNative } from './insert';
import { baseKeyNames, decodeRowKey, keySchema } from './row_key';

import type { MultiUpdateParams, UpdateParams, ChangedResult } from '../index';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';

export async function singleUpdate(
  params: UpdateParams
): Promise<ChangedResult> {
  const { dynamodb, session, signal, set, from, where, columnRefMap } = params;

  const table_info = (await dynamodb.getTableCached(from.table, signal)).Table;
  const { key, rest } = extractKey(where, keySchema(table_info ?? {}), {
    session,
    signal,
    from,
    columnRefMap,
    isWrite: true,
  });
  if (!key) {
    throw new NoSingleOperationError();
  }
  const builder = createExpressionBuilder();
  const state = { session, signal, from, columnRefMap, builder, isWrite: true };
  const update = convertUpdate(set, state);
  const condition = convertConjuncts(rest, state);
  if (update.err || condition.err) {
    throw new NoSingleOperationError();
  }
  const [key_name] = Object.keys(key);
  const conditions = [
    `attribute_exists(${builder.name(key_name ?? '')})`,
    ...update.guards,
    ...(condition.value ? [condition.value] : []),
  ];
  const expression = [
    update.set_clauses.length > 0 ? `SET ${update.set_clauses.join(', ')}` : '',
    update.remove_clauses.length > 0
      ? `REMOVE ${update.remove_clauses.join(', ')}`
      : '',
  ]
    .filter(Boolean)
    .join(' ');

  try {
    const old = await dynamodb.updateItem(
      {
        table: from.table,
        key,
        expression,
        names: builder.names,
        values: builder.values,
        condition: conditions.map((part) => `(${part})`).join(' AND '),
        returnOnConditionFail: 'ALL_OLD',
      },
      signal
    );
    const result = {
      affectedRows: 1,
      changedRows: update.changed(old) ? 1 : 0,
    };
    tableIoFor(
      from.db ?? session.getCurrentDatabase(),
      from.table,
      'RAW'
    ).update += result.changedRows;
    return result;
  } catch (err: unknown) {
    if (err instanceof Error) {
      if (err.name === 'ValidationException') {
        throw new NoSingleOperationError();
      } else if (err.message === 'cond_fail' && update.guards.length > 0) {
        throw new NoSingleOperationError();
      } else if (
        err.message === 'cond_fail' ||
        err.name === 'ConditionalCheckFailedException'
      ) {
        return { affectedRows: 0, changedRows: 0 };
      }
    }
    logger.error('singleUpdate: err:', err);
    throw err;
  }
}

export async function multipleUpdate(
  params: MultiUpdateParams
): Promise<ChangedResult> {
  const { dynamodb, list, signal } = params;

  let affectedRows = 0;
  let changedRows = 0;

  for (const object of list) {
    signal.throwIfAborted();
    const { database, table, update_list } = object;
    const key_list = baseKeyNames(
      (await dynamodb.getTableCached(table, signal)).Table ?? {}
    );

    const transformedList: SetRowByKeys[] = update_list.map((item) => ({
      key: decodeRowKey(item.key) as unknown as string[],
      set_list: item.set_list.map((set) => ({
        column: set.column,
        value: toJsonNative(set.value) as AttributeValue | null | string,
      })),
    }));

    try {
      await dynamodb.updateItems(
        { table, key_list, list: transformedList },
        signal
      );
      affectedRows += update_list.length;
      changedRows += update_list.length;
      tableIoFor(database, table, 'RAW').update += update_list.length;
    } catch (err) {
      logger.error('multipleUpdate: updateItems: err:', err, 'table:', table);
      throw err;
    }
  }

  return { affectedRows, changedRows };
}

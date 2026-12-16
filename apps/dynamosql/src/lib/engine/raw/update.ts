import { logger } from '@dynamosql/shared';

import { NoSingleOperationError } from '@/error';
import {
  convertValueExpression,
  convertWhere,
} from '@/lib/helpers/convert_partiql/convert_where';
import { tableIoFor } from '@/lib/perf';
import type { SetRowByKeys, ItemRecord } from '@/tools/dynamodb';
import {
  escapeIdentifier,
  escapeValue,
  valueToNative,
} from '@/tools/dynamodb_helper';

import { toJsonNative } from './insert';
import { baseKeyNames, decodeRowKey } from './row_key';

import type { MultiUpdateParams, UpdateParams, ChangedResult } from '../index';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';

export async function singleUpdate(
  params: UpdateParams
): Promise<ChangedResult> {
  const { dynamodb, session, signal, set, from, where, columnRefMap } = params;

  const where_result = convertWhere(where, {
    session,
    signal,
    from,
    columnRefMap,
  });
  if (where_result.err || !where_result.value) {
    throw new NoSingleOperationError();
  }
  const value_list = set.map((object) => {
    const { value } = object;
    if (
      'type' in value &&
      (value.type === 'single_quote_string' ||
        value.type === 'double_quote_string')
    ) {
      return escapeValue(toJsonNative(value.value));
    }
    let ret: string | number | boolean | null | undefined;
    const result = convertValueExpression(value, {
      session,
      signal,
      from,
      columnRefMap,
    });
    if (result.err) {
      throw new NoSingleOperationError();
    } else {
      ret = result.value;
    }
    return ret;
  });

  const sets = set
    .map((object, i) => escapeIdentifier(object.column) + ' = ' + value_list[i])
    .join(', ');

  const sql = `
UPDATE ${escapeIdentifier(from.table)}
SET ${sets}
WHERE ${where_result.value}
RETURNING MODIFIED OLD *
`;
  try {
    const results = await dynamodb.queryQL({ sql, signal });
    const resultArray = (
      Array.isArray(results[0]) ? results[0] : results
    ) as ItemRecord[];
    const result = { affectedRows: 1, changedRows: 0 };
    set.forEach((object, i) => {
      const { column } = object;
      const value = value_list[i];
      if (
        value !== escapeValue(valueToNative(resultArray[0]?.[column] ?? null))
      ) {
        result.changedRows = 1;
      }
    });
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
      } else if (err.name === 'ConditionalCheckFailedException') {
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

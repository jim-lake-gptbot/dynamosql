import { logger } from '@dynamosql/shared';

import { NoSingleOperationError } from '@/error';
import { convertWhere } from '@/lib/helpers/convert_partiql/convert_where';
import { tableIoFor } from '@/lib/perf';
import { escapeIdentifier } from '@/tools/dynamodb_helper';

import { baseKeyNames, decodeRowKey } from './row_key';

import type { DeleteParams, MultiDeleteParams, AffectedResult } from '../index';

export async function singleDelete(
  params: DeleteParams
): Promise<AffectedResult> {
  const { dynamodb, session, signal, from, where, columnRefMap } = params;

  const result = convertWhere(where, { session, signal, from, columnRefMap });
  if (result.err || !result.value) {
    throw new NoSingleOperationError();
  }

  const sql = `
DELETE FROM ${escapeIdentifier(from.table)}
WHERE ${result.value}
RETURNING ALL OLD *
`;

  try {
    const results = await dynamodb.queryQL({ sql, signal });
    const resultArray = Array.isArray(results[0]) ? results[0] : results;
    tableIoFor(
      from.db ?? session.getCurrentDatabase(),
      from.table,
      'RAW'
    ).delete += resultArray.length;
    return { affectedRows: resultArray.length };
  } catch (err: unknown) {
    if (err instanceof Error) {
      if (err.name === 'ValidationException') {
        throw new NoSingleOperationError();
      } else if (err.name === 'ConditionalCheckFailedException') {
        return { affectedRows: 0 };
      }
    }
    logger.error('singleDelete: query err:', err);
    throw err;
  }
}

export async function multipleDelete(
  params: MultiDeleteParams
): Promise<AffectedResult> {
  const { dynamodb, list, signal } = params;
  let affectedRows = 0;
  for (const object of list) {
    signal.throwIfAborted();
    const { database, table, delete_list } = object;
    try {
      const key_list = baseKeyNames(
        (await dynamodb.getTableCached(table, signal)).Table ?? {}
      );
      await dynamodb.deleteItems(
        { table, key_list, list: delete_list.map(decodeRowKey) },
        signal
      );
      affectedRows += delete_list.length;
      tableIoFor(database, table, 'RAW').delete += delete_list.length;
    } catch (err) {
      logger.error('multipleDelete: deleteItems: err:', err, table);
      throw err;
    }
  }
  return { affectedRows };
}

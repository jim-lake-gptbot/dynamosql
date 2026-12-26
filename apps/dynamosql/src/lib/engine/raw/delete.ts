import { logger } from '@dynamosql/shared';

import { NoSingleOperationError } from '@/error';
import { ensureDynamodb } from '@/lib/engine/helpers/ensure_dynamodb';
import { createExpressionBuilder } from '@/lib/helpers/convert_dynamo_expression/builder';
import { convertConjuncts } from '@/lib/helpers/convert_dynamo_expression/convert_condition';
import { extractKey } from '@/lib/helpers/convert_dynamo_expression/extract_key';
import { tableIoFor } from '@/lib/perf';
import { BATCH_LIMIT, QUERY_LIMIT } from '@/tools/dynamodb';
import { parallelBatch } from '@/tools/parallel_batch';

import { baseKeyNames, decodeRowKeyRecord, keySchema } from './row_key';

import type { DeleteParams, MultiDeleteParams, AffectedResult } from '../index';

export async function singleDelete(
  params: DeleteParams
): Promise<AffectedResult> {
  ensureDynamodb(params);
  const { dynamodb, session, signal, from, where, columnRefMap } = params;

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
  const condition = convertConjuncts(rest, {
    session,
    signal,
    from,
    columnRefMap,
    builder,
    isWrite: true,
  });
  if (condition.err) {
    throw new NoSingleOperationError();
  }

  try {
    const old = await dynamodb.deleteItem(
      {
        table: from.table,
        key,
        names: builder.names,
        values: builder.values,
        condition: condition.value ?? undefined,
      },
      signal
    );
    const affectedRows = old ? 1 : 0;
    tableIoFor(
      from.db ?? session.getCurrentDatabase(),
      from.table,
      'RAW'
    ).delete += affectedRows;
    return { affectedRows };
  } catch (err: unknown) {
    if (err instanceof Error) {
      if (err.name === 'ValidationException') {
        throw new NoSingleOperationError();
      } else if (
        err.message === 'cond_fail' ||
        err.name === 'ConditionalCheckFailedException'
      ) {
        return { affectedRows: 0 };
      }
    }
    logger.error('singleDelete: err:', err);
    throw err;
  }
}

export async function multipleDelete(
  params: MultiDeleteParams
): Promise<AffectedResult> {
  ensureDynamodb(params);
  const { dynamodb, list, signal } = params;
  let affectedRows = 0;
  for (const object of list) {
    signal.throwIfAborted();
    const { database, table, delete_list } = object;
    try {
      const key_list = baseKeyNames(
        (await dynamodb.getTableCached(table, signal)).Table ?? {}
      );
      await parallelBatch(
        delete_list,
        BATCH_LIMIT,
        QUERY_LIMIT,
        (batch) =>
          dynamodb.transactWriteItems(
            batch.map((row) => ({
              delete: { table, key: decodeRowKeyRecord(key_list, row) },
            })),
            signal
          ),
        signal
      );
      affectedRows += delete_list.length;
      tableIoFor(database, table, 'RAW').delete += delete_list.length;
    } catch (err) {
      logger.error('multipleDelete: transactWriteItems: err:', err, table);
      throw err;
    }
  }
  return { affectedRows };
}

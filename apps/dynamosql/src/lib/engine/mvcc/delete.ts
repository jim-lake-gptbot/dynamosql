import { NoSingleOperationError } from '@/error';
import type { ItemRecord } from '@/tools/dynamodb_helper';

import { planExactKeys } from './helpers/key_plan';
import { matchingRows } from './helpers/match_rows';
import { tableEncoders } from './storage';
import {
  assertItemLimit,
  changeJson,
  commitWithRetry,
  declaredDataKey,
  findCurrentTable,
  newStatementState,
  secondaryWrites,
  startWrite,
} from './write';

import type { AffectedResult, DeleteParams } from '../index';
import type { MvccContext } from './storage';

const CONFLICT_MESSAGE =
  'mvcc delete kept conflicting with other commits; retry the statement';
const UNRESOLVED_MESSAGE =
  'mvcc delete commit outcome is unresolved; the row may still be deleted';

export async function singleDelete(
  params: DeleteParams
): Promise<AffectedResult> {
  const { dynamodb, session, signal, from, where, columnRefMap } = params;
  const database = from.db;
  if (!database || where === null) {
    throw new NoSingleOperationError();
  }

  const ctx: MvccContext = { dynamodb, session, signal };
  const start = await startWrite(ctx, from.table);
  let affectedRows = 0;
  const committed = await commitWithRetry(
    ctx,
    start,
    { conflict: CONFLICT_MESSAGE, unresolved: UNRESOLVED_MESSAGE },
    async (snapshot, tx, attempt) => {
      signal.throwIfAborted();
      const found = await findCurrentTable(
        ctx,
        snapshot,
        attempt,
        database,
        from.table
      );
      const current = found.snapshot;
      const table = found.table;
      const encoders = tableEncoders.get(table);
      if (encoders === undefined) {
        throw new Error(
          `mvcc table ${table.name} has no loaded index encoders`
        );
      }
      const keys = planExactKeys(
        where,
        table,
        from,
        columnRefMap,
        session.timeZone
      );
      if (keys === null) {
        throw new NoSingleOperationError();
      }
      const matches = await matchingRows({
        ctx,
        signal,
        snapshot: current,
        encoders,
        table,
        from,
        keys,
        where,
        columnRefMap,
      });
      if (matches.length === 0) {
        return undefined;
      }

      const statement = newStatementState();
      const changes: string[] = [];
      const rows: { table: string; item: ItemRecord }[] = [];
      for (const { version } of matches) {
        const oldKey = declaredDataKey(encoders, version);
        const writes = secondaryWrites(
          table,
          current,
          encoders,
          version,
          tx,
          oldKey,
          'delete',
          statement
        );
        changes.push(
          changeJson('delete', table, table.dynamodb_table, {
            [oldKey.name]: oldKey.attr,
          }),
          ...writes.changes
        );
        rows.push(
          {
            table: `_${table.dynamodb_table}`,
            item: {
              [oldKey.name]: oldKey.attr,
              TX_ID: { N: String(tx) },
              DELETED: { BOOL: true },
            },
          },
          ...writes.rows
        );
      }
      assertItemLimit('delete', rows.length + 2);
      affectedRows = matches.length;
      return { snapshot: current, changes, rows };
    }
  );
  return { affectedRows: committed ? affectedRows : 0 };
}

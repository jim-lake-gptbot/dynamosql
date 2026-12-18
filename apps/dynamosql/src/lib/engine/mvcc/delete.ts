import { NoSingleOperationError } from '@/error';

import { planExactKeys } from './helpers/key_plan';
import { matchingRows } from './helpers/match_rows';
import { tableEncoders } from './storage';
import {
  declaredDataKey,
  findCurrentTable,
  newStatementState,
  runWrite,
  secondaryWrites,
} from './write';

import type { AffectedResult, DeleteParams } from '../index';
import type { MvccContext } from './storage';
import type { PlanEntry, PlanRead } from './write';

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
  let affectedRows = 0;
  const committed = await runWrite(
    ctx,
    params.transaction,
    from.table,
    {
      verb: 'delete',
      conflict: CONFLICT_MESSAGE,
      unresolved: UNRESOLVED_MESSAGE,
    },
    async (snapshot, tx, attempt, ordinals) => {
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
      const { matched: matches, reads: matchReads } = await matchingRows({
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
        return { snapshot: current, entries: [], reads: matchReads };
      }

      const statement = newStatementState(ordinals);
      const entries: PlanEntry[] = [];
      const reads: PlanRead[] = [...matchReads];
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
        reads.push(...writes.uniqueChecks.map((check) => check.read));
        entries.push(
          {
            table: `_${table.dynamodb_table}`,
            item: {
              [oldKey.name]: oldKey.attr,
              TX_ID: { N: String(tx) },
              DELETED: { BOOL: true },
            },
            kind: 'delete',
            tableDef: table,
            dynamodbTable: table.dynamodb_table,
            pk: { [oldKey.name]: oldKey.attr },
          },
          ...writes.entries
        );
      }
      affectedRows = matches.length;
      return { snapshot: current, entries, reads };
    }
  );
  return { affectedRows: committed ? affectedRows : 0 };
}

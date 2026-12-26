import { NoSingleOperationError } from '@/error';
import { ensureDynamodb } from '@/lib/engine/helpers/ensure_dynamodb';
import { tableIoFor } from '@/lib/perf';
import type { ItemRecord } from '@/tools/dynamodb_helper';

import { planExactKeys } from './helpers/key_plan';
import { matchingRows, readVersions } from './helpers/match_rows';
import { physicalId } from './identity';
import { tableEncoders } from './storage';
import { rowKeyAttr, stageStatement } from './transaction';
import {
  commitPinnedWrite,
  declaredDataKey,
  findCurrentTable,
  newStatementState,
  runWrite,
  secondaryWrites,
} from './write';

import type {
  AffectedResult,
  DeleteChange,
  DeleteParams,
  MultiDeleteParams,
} from '../index';
import type { KeyLookup } from './helpers/match_rows';
import type { MvccContext, Snapshot, TableEncoders } from './storage';
import type { PlanEntry, PlanRead, StatementState } from './write';
import type { TableDef } from '@dynamodb/mvcc-types';

const CONFLICT_MESSAGE =
  'mvcc delete kept conflicting with other commits; retry the statement';
const UNRESOLVED_MESSAGE =
  'mvcc delete commit outcome is unresolved; the row may still be deleted';

interface RowDelete {
  entries: PlanEntry[];
  reads: PlanRead[];
}

export function deleteRowWrites(
  table: TableDef,
  snapshot: Snapshot,
  encoders: TableEncoders,
  version: ItemRecord,
  tx: number,
  statement: StatementState
): RowDelete {
  const oldKey = declaredDataKey(encoders, version);
  const writes = secondaryWrites(
    table,
    snapshot,
    encoders,
    version,
    tx,
    oldKey,
    'delete',
    statement
  );
  return {
    entries: [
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
      ...writes.entries,
    ],
    reads: writes.uniqueChecks.map((check) => check.read),
  };
}

export async function singleDelete(
  params: DeleteParams
): Promise<AffectedResult> {
  ensureDynamodb(params);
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
        const rowWrites = deleteRowWrites(
          table,
          current,
          encoders,
          version,
          tx,
          statement
        );
        entries.push(...rowWrites.entries);
        reads.push(...rowWrites.reads);
      }
      affectedRows = matches.length;
      return { snapshot: current, entries, reads };
    }
  );
  return { affectedRows: committed ? affectedRows : 0 };
}

export async function multipleDelete(
  params: MultiDeleteParams
): Promise<AffectedResult> {
  ensureDynamodb(params);
  const { dynamodb, session, signal, transaction, list } = params;
  const first = list[0];
  if (first === undefined) {
    return { affectedRows: 0 };
  }
  const ctx: MvccContext = { dynamodb, session, signal };
  let perChange = new Map<DeleteChange, number>();
  const messages = {
    verb: 'delete' as const,
    conflict: CONFLICT_MESSAGE,
    unresolved: UNRESOLVED_MESSAGE,
  };
  async function planDelete(
    snapshot: Snapshot,
    tx: number,
    attempt: number,
    ordinals: Map<string, number>
  ) {
    signal.throwIfAborted();
    perChange = new Map();
    const statement = newStatementState(ordinals);
    const entries: PlanEntry[] = [];
    const reads: PlanRead[] = [];
    const seen = new Set<string>();
    let current = snapshot;
    for (const change of list) {
      const found = await findCurrentTable(
        ctx,
        current,
        attempt,
        change.database,
        change.table
      );
      current = found.snapshot;
      const table = found.table;
      const encoders = tableEncoders.get(table);
      if (encoders === undefined) {
        throw new Error(
          `mvcc table ${table.name} has no loaded index encoders`
        );
      }
      const keyName = encoders.primary.key.name;
      const type = encoders.primary.key.type;
      const lookups: KeyLookup[] = [];
      for (const key of change.delete_list) {
        const attr = rowKeyAttr(type, String(key));
        const id = physicalId(table.dynamodb_table, { [keyName]: attr });
        if (!seen.has(id)) {
          seen.add(id);
          lookups.push({ name: keyName, attr });
        }
      }
      reads.push(
        ...lookups.map((lookup) => ({
          dynamodbTable: table.dynamodb_table,
          pk: { [lookup.name]: lookup.attr },
        }))
      );
      const versions = await readVersions({
        ctx,
        signal,
        snapshot: current,
        table,
        lookups,
      });
      for (const version of versions) {
        if (version === undefined || version.DELETED?.BOOL === true) {
          continue;
        }
        const rowWrites = deleteRowWrites(
          table,
          current,
          encoders,
          version,
          tx,
          statement
        );
        entries.push(...rowWrites.entries);
        reads.push(...rowWrites.reads);
        perChange.set(change, (perChange.get(change) ?? 0) + 1);
      }
    }
    return { snapshot: current, entries, reads };
  }
  const committed = transaction.autoCommit
    ? await commitPinnedWrite(ctx, transaction, messages, planDelete)
    : await stageStatement(ctx, transaction, planDelete);
  if (!committed) {
    return { affectedRows: 0 };
  }
  let affectedRows = 0;
  for (const [change, count] of perChange) {
    tableIoFor(change.database, change.table, 'MVCC').delete += count;
    affectedRows += count;
  }
  return { affectedRows };
}

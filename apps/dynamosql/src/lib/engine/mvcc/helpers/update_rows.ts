import { SQLError } from '@/error';
import type {
  CellRow,
  CellValue,
  ColumnDef as EngineColumn,
} from '@/lib/engine';
import type { CellConvertFlags } from '@/lib/engine/helpers/cell_convert';
import { cellConvert } from '@/lib/engine/helpers/cell_convert';
import { physicalId } from '@/lib/engine/mvcc/identity';
import { encodeRow } from '@/lib/engine/mvcc/values';
import { createValueEqual } from '@/lib/expression';
import type { ValueEqual } from '@/lib/expression';
import type { Session } from '@/session';
import type { ItemRecord } from '@/tools/dynamodb_helper';

import { firstVisibleVersion } from '../storage';
import {
  declaredDataKey,
  encoderValues,
  newStatementState,
  secondaryWrites,
} from '../write';

import type { MvccContext, Snapshot, TableEncoders } from '../storage';
import type {
  PlanEntry,
  PlanRead,
  StatementState,
  UniqueCheck,
} from '../write';
import type { ColumnDef, TableDef } from '@dynamodb/mvcc-types';

export interface UniqueScope {
  ctx: MvccContext;
  snapshot: Snapshot;
  freedByRow: Set<string>;
  freed: Set<string>;
  live: Set<string>;
}

export interface SameKeyParams {
  ctx: MvccContext;
  table: TableDef;
  snapshot: Snapshot;
  encoders: TableEncoders;
  version: ItemRecord;
  newItem: ItemRecord;
  tx: number;
  statement: StatementState;
  freed: Set<string>;
  live: Set<string>;
  ignore: boolean;
}

export interface SameKeyUpdate {
  entries: PlanEntry[];
  reads: PlanRead[];
}

export interface ChangedRow {
  changedColumns: ColumnDef[];
  newItem: ItemRecord;
}

export async function uniqueConflict(
  scope: UniqueScope,
  checks: UniqueCheck[]
): Promise<UniqueCheck | undefined> {
  for (const check of checks) {
    const id = physicalId(check.read.dynamodbTable, check.read.pk);
    if (scope.live.has(id)) {
      return check;
    }
    if (scope.freed.has(id) || scope.freedByRow.has(id)) {
      continue;
    }
    scope.ctx.signal.throwIfAborted();
    const version = await firstVisibleVersion(
      scope.ctx,
      scope.snapshot,
      check.query
    );
    if (version !== undefined && version.DELETED?.BOOL !== true) {
      return check;
    }
  }
  return undefined;
}

export function convertAssigned(
  value: CellValue,
  column: EngineColumn,
  flags: CellConvertFlags
): CellValue {
  const converted = cellConvert(value, column, flags);
  if (converted === null && value !== null && flags.strict && !flags.ignore) {
    throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE' });
  }
  return converted;
}

export function createEqualers(
  columns: readonly EngineColumn[],
  session: Session,
  signal: AbortSignal
): Map<string, ValueEqual> {
  return new Map(
    columns.map((column) => [
      column.name,
      createValueEqual(column, session, signal),
    ])
  );
}

export function changedRow(
  table: TableDef,
  version: ItemRecord,
  row: CellRow,
  updatedRow: CellRow,
  columnEqual: ReadonlyMap<string, ValueEqual>
): ChangedRow | undefined {
  const changedColumns = table.columns.filter((col) => {
    const a = row[col.column_name];
    const b = updatedRow[col.column_name];
    const equal = columnEqual.get(col.column_name);
    return equal === undefined ? a !== b : !equal(a, b);
  });
  if (changedColumns.length === 0) {
    return undefined;
  }
  const encodedUpdate = encodeRow(table, updatedRow);
  const newItem: ItemRecord = { ...version };
  for (const column of changedColumns) {
    newItem[column.dynamodb_name] = encodedUpdate[column.dynamodb_name] ?? {
      NULL: true,
    };
  }
  return { changedColumns, newItem };
}

export async function sameKeyUpdate(
  params: SameKeyParams
): Promise<SameKeyUpdate | undefined> {
  const { ctx, table, snapshot, encoders, version, newItem, tx } = params;
  const { statement, freed, live, ignore } = params;
  const key = declaredDataKey(encoders, version);
  const secondaryWithout = {
    ...encoders,
    secondary: encoders.secondary.filter(
      (encoder) =>
        JSON.stringify(encoderValues(encoder.columns, version).map(String)) !==
        JSON.stringify(encoderValues(encoder.columns, newItem).map(String))
    ),
  };
  const removed = secondaryWrites(
    table,
    snapshot,
    secondaryWithout,
    version,
    tx,
    key,
    'delete',
    newStatementState(statement.ordinals)
  );
  const added = secondaryWrites(
    table,
    snapshot,
    secondaryWithout,
    newItem,
    tx,
    key,
    'insert',
    newStatementState(statement.ordinals)
  );
  const scope: UniqueScope = {
    ctx,
    snapshot,
    freedByRow: new Set(
      removed.uniqueChecks.map((check) =>
        physicalId(check.read.dynamodbTable, check.read.pk)
      )
    ),
    freed,
    live,
  };
  const conflict = await uniqueConflict(scope, added.uniqueChecks);
  if (conflict !== undefined) {
    if (!ignore) {
      throw new SQLError({
        err: 'dup_primary_key_entry',
        args: [conflict.keyValue, conflict.keyName],
      });
    }
    return undefined;
  }
  for (const check of removed.uniqueChecks) {
    freed.add(physicalId(check.read.dynamodbTable, check.read.pk));
  }
  for (const check of added.uniqueChecks) {
    live.add(physicalId(check.read.dynamodbTable, check.read.pk));
  }
  const image: ItemRecord = { ...newItem };
  delete image.TX_ID;
  return {
    entries: [
      {
        table: `_${table.dynamodb_table}`,
        item: { ...image, TX_ID: { N: String(tx) } },
        kind: 'update',
        tableDef: table,
        dynamodbTable: table.dynamodb_table,
        pk: { [key.name]: key.attr },
        values: image,
      },
      ...removed.entries,
      ...added.entries,
    ],
    reads: [
      ...removed.uniqueChecks.map((check) => check.read),
      ...added.uniqueChecks.map((check) => check.read),
    ],
  };
}

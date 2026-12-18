import { NoSingleOperationError, SQLError } from '@/error';
import { cellConvert, cellValueEqual } from '@/lib/engine/helpers/cell_convert';
import { isSelectSubquery } from '@/lib/expression/evaluate';
import type { EvaluationState } from '@/lib/expression/evaluate';
import type { SourceRow } from '@/lib/handler_types';
import { isDefaultValue } from '@/lib/helpers/ast_helper';
import { lowerKeys } from '@/lib/helpers/duplicate_update';
import { evaluateCell } from '@/lib/helpers/run_value';
import type { ItemRecord } from '@/tools/dynamodb_helper';

import { primaryColumnsOf, toTableInfo } from './catalog';
import { planExactKeys } from './helpers/key_plan';
import { matchingRows } from './helpers/match_rows';
import { firstVisibleVersion, tableEncoders } from './storage';
import { encodeRow } from './values';
import {
  assertItemLimit,
  commitWithRetry,
  declaredDataKey,
  encoderValues,
  findCurrentTable,
  newStatementState,
  secondaryWrites,
  startWrite,
} from './write';

import type {
  CellRow,
  ChangedResult,
  TableInfoMap,
  UpdateParams,
} from '../index';
import type { MvccContext } from './storage';
import type { PlanEntry, PlanRead } from './write';

const CONFLICT_MESSAGE =
  'mvcc update kept conflicting with other commits; retry the statement';
const UNRESOLVED_MESSAGE =
  'mvcc update commit outcome is unresolved; the row may still be updated';

export async function singleUpdate(
  params: UpdateParams
): Promise<ChangedResult> {
  const { dynamodb, session, signal, from, where, set, columnRefMap } = params;
  const database = from.db;
  if (
    !database ||
    where === null ||
    set.some(
      (item) => isDefaultValue(item.value) || isSelectSubquery(item.value)
    )
  ) {
    throw new NoSingleOperationError();
  }

  const ctx: MvccContext = { dynamodb, session, signal };
  const start = await startWrite(ctx, from.table);
  let matchedRows = 0;
  let changedRows = 0;
  await commitWithRetry(
    ctx,
    start,
    {
      verb: 'update',
      conflict: CONFLICT_MESSAGE,
      unresolved: UNRESOLVED_MESSAGE,
    },
    async (snapshot, tx, attempt) => {
      signal.throwIfAborted();
      matchedRows = 0;
      changedRows = 0;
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
      const keyColumns = primaryColumnsOf(table);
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
      const { matched: matches, reads } = await matchingRows({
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
      matchedRows = matches.length;

      const engineColumns = toTableInfo(table).column_list;
      const tableInfoMap: TableInfoMap = new Map([
        [
          from,
          {
            isCaseSensitive: false,
            is_open: false,
            columns: engineColumns.map((column) => ({
              ...column,
              name_lc: column.name.toLowerCase(),
            })),
          },
        ],
      ]);
      const state: EvaluationState = {
        session,
        signal,
        columnRefMap,
        tableInfoMap,
        isWrite: true,
        isIgnore: false,
      };
      const statement = newStatementState();
      const entries: PlanEntry[] = [];
      const planReads: PlanRead[] = [...reads];
      for (const { row, version } of matches) {
        const updatedRow: CellRow = { ...row };
        for (const item of set) {
          const column = table.columns.find(
            (col) => col.column_name.toLowerCase() === item.column.toLowerCase()
          );
          if (
            column === undefined ||
            keyColumns.some((key) => key.column_name === column.column_name)
          ) {
            throw new NoSingleOperationError();
          }
          const sourceRow: SourceRow = {
            source: new Map([[from, lowerKeys(updatedRow)]]),
            group: null,
            result: null,
          };
          const raw = await evaluateCell(item.value, state, sourceRow);
          const engineColumn = engineColumns.find(
            (col) => col.name === column.column_name
          );
          if (engineColumn === undefined) {
            throw new NoSingleOperationError();
          }
          const converted = cellConvert(raw, engineColumn, {
            strict: session.strictMode,
            singleRow: true,
            ignore: false,
            timeZone: session.timeZone,
          });
          if (converted === null && raw !== null && session.strictMode) {
            throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE' });
          }
          updatedRow[column.column_name] = converted;
        }
        const changedColumns = table.columns.filter(
          (col) =>
            !cellValueEqual(row[col.column_name], updatedRow[col.column_name])
        );
        if (changedColumns.length === 0) {
          continue;
        }
        changedRows += 1;

        const encodedUpdate = encodeRow(table, updatedRow);
        const newItem: ItemRecord = { ...version };
        for (const column of changedColumns) {
          newItem[column.dynamodb_name] = encodedUpdate[
            column.dynamodb_name
          ] ?? { NULL: true };
        }
        const key = declaredDataKey(encoders, version);
        const secondaryWithout = {
          ...encoders,
          secondary: encoders.secondary.filter(
            (encoder) =>
              JSON.stringify(
                encoderValues(encoder.columns, version).map(String)
              ) !==
              JSON.stringify(
                encoderValues(encoder.columns, newItem).map(String)
              )
          ),
        };
        const removed = secondaryWrites(
          table,
          current,
          secondaryWithout,
          version,
          tx,
          key,
          'delete',
          statement
        );
        const added = secondaryWrites(
          table,
          current,
          secondaryWithout,
          newItem,
          tx,
          key,
          'insert',
          statement
        );
        planReads.push(...added.uniqueChecks.map((check) => check.read));
        const conflicts = await Promise.all(
          added.uniqueChecks.map((check) =>
            firstVisibleVersion(ctx, current, check)
          )
        );
        conflicts.forEach((conflict, i) => {
          const check = added.uniqueChecks[i];
          if (
            check !== undefined &&
            conflict !== undefined &&
            conflict.DELETED?.BOOL !== true
          ) {
            throw new SQLError({
              err: 'dup_primary_key_entry',
              args: [check.keyValue, check.keyName],
            });
          }
        });

        const image: ItemRecord = { ...newItem };
        delete image.TX_ID;
        entries.push(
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
          ...added.entries
        );
      }
      if (changedRows === 0) {
        return undefined;
      }
      assertItemLimit('update', entries.length + 2);
      return { snapshot: current, entries, reads: planReads };
    }
  );
  return { affectedRows: matchedRows, changedRows };
}

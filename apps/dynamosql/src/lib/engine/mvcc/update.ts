import { NoSingleOperationError } from '@/error';
import { ensureDynamodb } from '@/lib/engine/helpers/ensure_dynamodb';
import type {
  EvaluationState,
  GetValueResult,
} from '@/lib/expression/evaluate';
import { compileAsync } from '@/lib/expression/value';
import type { SourceRow } from '@/lib/handler_types';
import { isDefaultValue, isSelectSubquery } from '@/lib/helpers/ast_helper';
import { statementTimeCell } from '@/lib/helpers/column_default';
import { lowerKeys } from '@/lib/helpers/duplicate_update';
import { evaluateCompiled } from '@/lib/helpers/run_value';
import { tableIoFor } from '@/lib/perf';

import { primaryColumnsOf, toTableInfo } from './catalog';
import { planExactKeys } from './helpers/key_plan';
import { matchingRows } from './helpers/match_rows';
import {
  changedRow,
  convertAssigned,
  createEqualers,
  sameKeyUpdate,
} from './helpers/update_rows';
import { tableEncoders } from './storage';
import { stageStatement } from './transaction';
import {
  commitPinnedWrite,
  findCurrentTable,
  newStatementState,
} from './write';

import type {
  CellRow,
  ChangedResult,
  ColumnDef as EngineColumnDef,
  TableInfoMap,
  UpdateParams,
} from '../index';
import type { MvccContext, Snapshot } from './storage';
import type { PlanEntry, PlanRead } from './write';
import type { ColumnDef } from '@dynamodb/mvcc-types';
import type { SetList } from 'node-sql-parser/build/mysql';

const UPDATE_KEY_PLAN_ITEMS = 1000;

interface SetPlanItem {
  item: SetList;
  resolved?: {
    column: ColumnDef;
    engineColumn?: EngineColumnDef;
    compiled?: GetValueResult;
  };
}

export const CONFLICT_MESSAGE =
  'mvcc update kept conflicting with other commits; retry the statement';
export const UNRESOLVED_MESSAGE =
  'mvcc update commit outcome is unresolved; the row may still be updated';

export async function singleUpdate(
  params: UpdateParams
): Promise<ChangedResult> {
  ensureDynamodb(params);
  const {
    dynamodb,
    session,
    signal,
    transaction,
    from,
    where,
    set,
    columnRefMap,
    ignore,
  } = params;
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
  const isIgnore = Boolean(ignore);
  const messages = {
    verb: 'update' as const,
    conflict: CONFLICT_MESSAGE,
    unresolved: UNRESOLVED_MESSAGE,
  };
  let matchedRows = 0;
  let changedRows = 0;

  async function planUpdate(
    snapshot: Snapshot,
    tx: number,
    attempt: number,
    ordinals: Map<string, number>
  ) {
    signal.throwIfAborted();
    matchedRows = 0;
    changedRows = 0;
    const found = await findCurrentTable(
      ctx,
      snapshot,
      attempt,
      database ?? '',
      from.table
    );
    const current = found.snapshot;
    const table = found.table;
    const encoders = tableEncoders.get(table);
    if (encoders === undefined) {
      throw new Error(`mvcc table ${table.name} has no loaded index encoders`);
    }
    const keyColumns = primaryColumnsOf(table);
    const keys = planExactKeys(
      where,
      table,
      from,
      columnRefMap,
      session.timeZone,
      UPDATE_KEY_PLAN_ITEMS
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
    const equalers = createEqualers(engineColumns, session, signal);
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
      isIgnore,
    };
    const entries: PlanEntry[] = [];
    const planReads: PlanRead[] = [...reads];
    const freed = new Set<string>();
    const live = new Set<string>();
    const statement = newStatementState(ordinals);
    const convertFlags = {
      strict: session.strictMode,
      singleRow: true,
      ignore: isIgnore,
      timeZone: session.timeZone,
    };
    const planItems: SetPlanItem[] = set.map((item) => ({ item }));
    for (const { row, version } of matches) {
      const updatedRow: CellRow = { ...row };
      const assigned = new Set<string>();
      for (const planItem of planItems) {
        let resolved = planItem.resolved;
        if (resolved === undefined) {
          const column = table.columns.find(
            (col) =>
              col.column_name.toLowerCase() ===
              planItem.item.column.toLowerCase()
          );
          if (
            column === undefined ||
            keyColumns.some((key) => key.column_name === column.column_name)
          ) {
            throw new NoSingleOperationError();
          }
          resolved = { column };
          planItem.resolved = resolved;
        }
        const { column } = resolved;
        let compiled = resolved.compiled;
        if (compiled === undefined) {
          compiled = compileAsync(planItem.item.value, state);
          resolved.compiled = compiled;
        }
        const sourceRow: SourceRow = {
          source: new Map([[from, lowerKeys(updatedRow)]]),
          group: null,
          result: null,
        };
        const evaluated = evaluateCompiled(compiled, state, sourceRow);
        const raw = evaluated instanceof Promise ? await evaluated : evaluated;
        let engineColumn = resolved.engineColumn;
        if (engineColumn === undefined) {
          engineColumn = engineColumns.find(
            (col) => col.name === column.column_name
          );
          if (engineColumn === undefined) {
            throw new NoSingleOperationError();
          }
          resolved.engineColumn = engineColumn;
        }
        updatedRow[column.column_name] = convertAssigned(
          raw,
          engineColumn,
          convertFlags
        );
        assigned.add(column.column_name);
      }
      if (
        [...assigned].some((name) => {
          const equal = equalers.get(name);
          const a = row[name];
          const b = updatedRow[name];
          return equal === undefined ? a !== b : !equal(a, b);
        })
      ) {
        for (const column of engineColumns) {
          if (column.onUpdateNow && !assigned.has(column.name)) {
            updatedRow[column.name] = statementTimeCell({
              column,
              session,
              convertFlags,
            });
          }
        }
      }
      const changed = changedRow(table, version, row, updatedRow, equalers);
      if (changed === undefined) {
        continue;
      }
      const result = await sameKeyUpdate({
        ctx,
        table,
        snapshot: current,
        encoders,
        version,
        newItem: changed.newItem,
        tx,
        statement,
        freed,
        live,
        ignore: isIgnore,
      });
      if (result === undefined) {
        continue;
      }
      changedRows += 1;
      entries.push(...result.entries);
      planReads.push(...result.reads);
    }
    if (changedRows === 0) {
      return undefined;
    }
    return { snapshot: current, entries, reads: planReads };
  }

  const committed = transaction.autoCommit
    ? await commitPinnedWrite(ctx, transaction, messages, planUpdate)
    : await stageStatement(ctx, transaction, planUpdate);
  if (committed) {
    tableIoFor(database, from.table, 'MVCC').update += changedRows;
  }
  return {
    affectedRows: matchedRows,
    changedRows: committed ? changedRows : 0,
  };
}

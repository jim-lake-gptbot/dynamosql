import { SQLError } from '@/error';
import { escapeIdentifier } from '@/tools/dynamodb_helper';
import type { ItemRecord } from '@/tools/dynamodb_helper';

import { cellConvert } from '../helpers/cell_convert';

import { toTableInfo } from './catalog';
import {
  MVCC_TABLES,
  firstVisibleVersion,
  readAttr,
  tableEncoders,
} from './storage';
import { encodeRow, fitsDecimalExactly } from './values';
import {
  declaredDataKey,
  findCurrentTable,
  isEmptyKey,
  keyText,
  newStatementState,
  runWrite,
  secondaryWrites,
} from './write';

import type { AffectedResult, CellRow, InsertParams } from '../index';
import type { DataKey, PlanEntry, PlanRead, UniqueCheck } from './write';

const ROW_ID_RESERVE = 32;
const CONFLICT_MESSAGE =
  'mvcc insert kept conflicting with other commits; retry the statement';
const UNRESOLVED_MESSAGE =
  'mvcc insert commit outcome is unresolved; the row may still be inserted';

interface RowIdRange {
  next: number;
  end: number;
}

const rowIdRanges = new WeakMap<object, Map<string, RowIdRange>>();

export async function insertRowList(
  params: InsertParams
): Promise<AffectedResult> {
  if (
    params.duplicate_mode !== undefined ||
    params.on_duplicate_update !== undefined
  ) {
    throw new Error('unsupported');
  }
  if (params.list.length === 0) {
    return { affectedRows: 0 };
  }
  const ctx = params;
  const domain = params.session.transactionDomain;
  let ranges = rowIdRanges.get(params.dynamodb);
  if (ranges === undefined) {
    ranges = new Map<string, RowIdRange>();
    rowIdRanges.set(params.dynamodb, ranges);
  }
  let rowIds: number[] = [];
  let rowIdTableUuid = '';

  const committed = await runWrite(
    ctx,
    params.transaction,
    params.table,
    {
      verb: 'insert',
      conflict: CONFLICT_MESSAGE,
      unresolved: UNRESOLVED_MESSAGE,
    },
    async (snapshot, tx, attempt, ordinals) => {
      ctx.signal.throwIfAborted();
      const found = await findCurrentTable(
        ctx,
        snapshot,
        attempt,
        params.database,
        params.table
      );
      const current = found.snapshot;
      const table = found.table;
      const encoders = tableEncoders.get(table);
      if (encoders === undefined) {
        throw new Error(
          `mvcc table ${table.name} has no loaded index encoders`
        );
      }
      const declared = encoders.primary.columns;
      if (declared.length === 0 && rowIdTableUuid !== table.table_uuid) {
        const count = params.list.length;
        const rangeKey = `${domain}\u0000${table.table_uuid}`;
        const range = ranges.get(rangeKey) ?? { next: 1, end: 0 };
        rowIds = [];
        if (range.end - range.next + 1 < count) {
          for (; range.next <= range.end; range.next++) {
            rowIds.push(range.next);
          }
          ctx.signal.throwIfAborted();
          const increment = Math.max(count - rowIds.length, ROW_ID_RESERVE);
          const counter = await params.dynamodb.updateItem(
            {
              table: MVCC_TABLES.autoIncrement,
              key: { table_uuid: { S: table.table_uuid } },
              expression:
                'SET #next_id = if_not_exists(#next_id, :start) + :increment',
              names: { '#next_id': 'next_id' },
              values: {
                ':start': { N: '1' },
                ':increment': { N: String(increment) },
              },
              returnValues: 'ALL_NEW',
            },
            ctx.signal
          );
          const high = readAttr(
            counter,
            MVCC_TABLES.autoIncrement,
            'next_id',
            'N'
          );
          range.next = high - increment;
          range.end = high - 1;
        }
        while (rowIds.length < count) {
          rowIds.push(range.next);
          range.next += 1;
        }
        ranges.set(rangeKey, range);
        rowIdTableUuid = table.table_uuid;
      }

      const state = newStatementState(ordinals);
      const engineColumns = toTableInfo(table).column_list;
      const primaryKeys = new Set<string>();
      const entries: PlanEntry[] = [];
      const checks: UniqueCheck[] = [];

      for (const [index, given] of params.list.entries()) {
        const cellRow: CellRow = {};
        for (const column of engineColumns) {
          const value = given[column.name];
          const mvccColumn = table.columns.find(
            (col) => col.column_name === column.name
          );
          if (
            value !== undefined &&
            mvccColumn !== undefined &&
            mvccColumn.mysql_type === 'DECIMAL' &&
            fitsDecimalExactly(mvccColumn, value)
          ) {
            cellRow[column.name] = String(value);
          } else if (value !== undefined) {
            cellRow[column.name] = cellConvert(value, column, {
              strict: params.session.strictMode,
              singleRow: params.single_row ?? false,
              ignore: params.is_ignore ?? false,
              timeZone:
                column.mysqlType === 'DATETIME'
                  ? 'UTC'
                  : params.session.timeZone,
            });
          } else if (column.default !== undefined) {
            cellRow[column.name] = cellConvert(column.default, column, {
              strict: true,
              singleRow: true,
              ignore: false,
              timeZone:
                column.mysqlType === 'DATETIME'
                  ? 'UTC'
                  : params.session.timeZone,
            });
          } else if (column.nullable) {
            cellRow[column.name] = null;
          } else {
            throw new SQLError({
              err: 'ER_NO_DEFAULT_FOR_FIELD',
              args: [column.name],
            });
          }
        }
        const row = encodeRow(table, cellRow);

        let dataKey: DataKey;
        if (encoders.primary.encode === undefined) {
          const rowId = rowIds[index];
          if (rowId === undefined) {
            throw new Error(
              `mvcc insert has no generated row id for row ${index}`
            );
          }
          dataKey = {
            name: 'DB_ROW_ID',
            attr: { N: String(rowId) },
            encoded: BigInt(rowId),
          };
        } else {
          dataKey = declaredDataKey(encoders, row);
        }
        if (isEmptyKey(dataKey.attr)) {
          throw new SQLError({
            err: 'ER_DATA_OUT_OF_RANGE',
            args: [dataKey.name],
          });
        }

        const rowItem: ItemRecord = {
          [dataKey.name]: dataKey.attr,
          TX_ID: { N: String(tx) },
          ...row,
        };
        const writes = secondaryWrites(
          table,
          current,
          encoders,
          row,
          tx,
          dataKey,
          'insert',
          state
        );
        entries.push(
          {
            table: `_${table.dynamodb_table}`,
            item: rowItem,
            kind: 'insert',
            tableDef: table,
            dynamodbTable: table.dynamodb_table,
            pk: { [dataKey.name]: dataKey.attr },
            values: row,
          },
          ...writes.entries
        );

        if (declared.length > 0) {
          const identity = keyText(dataKey.attr);
          const keyValue =
            dataKey.attr.B === undefined
              ? String(dataKey.attr.S ?? dataKey.attr.N)
              : Buffer.from(dataKey.attr.B).toString('hex');
          if (primaryKeys.has(identity)) {
            throw new SQLError({
              err: 'dup_primary_key_entry',
              args: [keyValue, 'PRIMARY'],
            });
          }
          primaryKeys.add(identity);
          const primaryRead: PlanRead = {
            dynamodbTable: table.dynamodb_table,
            pk: { [dataKey.name]: dataKey.attr },
          };
          checks.push({
            keyName: 'PRIMARY',
            keyValue,
            sql: `SELECT * FROM ${escapeIdentifier(`_${table.dynamodb_table}`)} WHERE ${escapeIdentifier(dataKey.name)} = ? AND TX_ID <= ${current.ownTx ?? current.highest} ORDER BY TX_ID DESC`,
            bound: [dataKey.attr],
            read: primaryRead,
          });
        }
        checks.push(...writes.uniqueChecks);
      }

      const versions = await Promise.all(
        checks.map((check) => firstVisibleVersion(ctx, current, check))
      );
      versions.forEach((version, i) => {
        const check = checks[i];
        if (
          check !== undefined &&
          version !== undefined &&
          version.DELETED?.BOOL !== true
        ) {
          throw new SQLError({
            err: 'dup_primary_key_entry',
            args: [check.keyValue, check.keyName],
          });
        }
      });

      return {
        snapshot: current,
        entries,
        reads: checks.map((check) => check.read),
      };
    }
  );
  return { affectedRows: committed ? params.list.length : 0 };
}

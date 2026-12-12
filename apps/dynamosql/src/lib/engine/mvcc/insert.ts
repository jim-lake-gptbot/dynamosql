import { SQLError } from '../../../error';
import { escapeIdentifier } from '../../../tools/dynamodb_helper';
import { cellConvert } from '../helpers/cell_convert';

import { toTableInfo } from './catalog';
import { MVCC_TABLES, isVisible, readAttr, tableEncoders } from './storage';
import { encodeRow, fitsDecimalExactly } from './values';
import {
  assertItemLimit,
  changeJson,
  commitWithRetry,
  declaredDataKey,
  findCurrentTable,
  isEmptyKey,
  secondaryWrites,
  startWrite,
} from './write';

import type { ItemRecord } from '../../../tools/dynamodb_helper';
import type { AffectedResult, CellRow, InsertParams } from '../index';
import type { MvccContext, Snapshot } from './storage';
import type { DataKey } from './write';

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
  const given = params.list[0];
  if (
    params.list.length !== 1 ||
    given === undefined ||
    params.duplicate_mode !== undefined ||
    params.on_duplicate_update !== undefined
  ) {
    throw new Error('unsupported');
  }
  const ctx = params;
  const domain = params.session.transactionDomain;
  let ranges = rowIdRanges.get(params.dynamodb);
  if (ranges === undefined) {
    ranges = new Map<string, RowIdRange>();
    rowIdRanges.set(params.dynamodb, ranges);
  }
  const start = await startWrite(ctx, params.table);
  let rowId = 0;
  let rowTableUuid = '';

  const committed = await commitWithRetry(
    ctx,
    start,
    { conflict: CONFLICT_MESSAGE, unresolved: UNRESOLVED_MESSAGE },
    async (snapshot, tx, attempt) => {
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
      if (declared.length === 0 && rowTableUuid !== table.table_uuid) {
        const rangeKey = `${domain}\u0000${table.table_uuid}`;
        let range = ranges.get(rangeKey);
        if (range === undefined || range.next > range.end) {
          ctx.signal.throwIfAborted();
          const counter = await params.dynamodb.updateItem({
            table: MVCC_TABLES.autoIncrement,
            key: { table_uuid: { S: table.table_uuid } },
            expression:
              'SET #next_id = if_not_exists(#next_id, :start) + :increment',
            names: { '#next_id': 'next_id' },
            values: {
              ':start': { N: '1' },
              ':increment': { N: String(ROW_ID_RESERVE) },
            },
            returnValues: 'ALL_NEW',
          });
          const high = readAttr(
            counter,
            MVCC_TABLES.autoIncrement,
            'next_id',
            'N'
          );
          range = { next: high - ROW_ID_RESERVE, end: high - 1 };
          ranges.set(rangeKey, range);
        }
        rowId = range.next;
        range.next += 1;
        rowTableUuid = table.table_uuid;
      }

      const cellRow: CellRow = {};
      for (const column of toTableInfo(table).column_list) {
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
              column.mysqlType === 'DATETIME' ? 'UTC' : params.session.timeZone,
          });
        } else if (column.default !== undefined) {
          cellRow[column.name] = cellConvert(column.default, column, {
            strict: true,
            singleRow: true,
            ignore: false,
            timeZone:
              column.mysqlType === 'DATETIME' ? 'UTC' : params.session.timeZone,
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

      const dataKey: DataKey =
        encoders.primary.encode === undefined
          ? {
              name: 'DB_ROW_ID',
              attr: { N: String(rowId) },
              encoded: BigInt(rowId),
            }
          : declaredDataKey(encoders, row);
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
        'insert'
      );
      const itemCount = writes.rows.length + 3;
      assertItemLimit('insert', itemCount);
      const changes = [
        changeJson(
          'insert',
          table,
          table.dynamodb_table,
          { [dataKey.name]: dataKey.attr },
          row
        ),
        ...writes.changes,
      ];

      if (declared.length > 0) {
        const rows = await ctx.dynamodb.queryQL({
          sql: `SELECT * FROM ${escapeIdentifier(`_${table.dynamodb_table}`)} WHERE ${escapeIdentifier(dataKey.name)} = ? AND TX_ID <= ${current.highest} ORDER BY TX_ID DESC`,
          bound: [dataKey.attr],
          consistent: true,
        });
        const keyValue =
          dataKey.attr.B === undefined
            ? String(dataKey.attr.S ?? dataKey.attr.N)
            : Buffer.from(dataKey.attr.B).toString('hex');
        await throwIfLiveVisible(ctx, current, rows, 'PRIMARY', keyValue);
      }
      for (const check of writes.uniqueChecks) {
        const rows = await ctx.dynamodb.queryQL({
          sql: check.sql,
          bound: check.bound,
          consistent: true,
        });
        await throwIfLiveVisible(
          ctx,
          current,
          rows,
          check.keyName,
          check.keyValue
        );
      }

      return {
        snapshot: current,
        changes,
        rows: [
          { table: `_${table.dynamodb_table}`, item: rowItem },
          ...writes.rows,
        ],
      };
    }
  );
  return { affectedRows: committed ? 1 : 0 };
}

async function throwIfLiveVisible(
  ctx: MvccContext,
  snapshot: Snapshot,
  rows: ItemRecord[],
  keyName: string,
  keyValue: string
): Promise<void> {
  for (const row of rows) {
    ctx.signal?.throwIfAborted();
    const txId = Number(readAttr(row, keyName, 'TX_ID', 'N'));
    if (!(await isVisible(ctx, snapshot, txId))) {
      continue;
    }
    if (row.DELETED?.BOOL !== true) {
      throw new SQLError({
        err: 'dup_primary_key_entry',
        args: [keyValue, keyName],
      });
    }
    return;
  }
}

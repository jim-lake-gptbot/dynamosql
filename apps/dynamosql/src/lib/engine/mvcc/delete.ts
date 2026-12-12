import { SQLError, NoSingleOperationError } from '../../../error';
import { escapeIdentifier } from '../../../tools/dynamodb_helper';
import { isColumnRef } from '../../helpers/ast_helper';
import { cellConvert } from '../helpers/cell_convert';

import { primaryColumnsOf, toTableInfo } from './catalog';
import { isVisible, readAttr, tableEncoders } from './storage';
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
import type {
  AffectedResult,
  CellRow,
  CellValue,
  DeleteParams,
} from '../index';
import type { MvccContext } from './storage';
import type { Binary } from 'node-sql-parser/build/mysql';

type Literal = string | number;

const CONFLICT_MESSAGE =
  'mvcc delete kept conflicting with other commits; retry the statement';
const UNRESOLVED_MESSAGE =
  'mvcc delete commit outcome is unresolved; the row may still be deleted';

export async function singleDelete(
  params: DeleteParams
): Promise<AffectedResult> {
  const { dynamodb, session, signal, from, where } = params;
  const database = from.db;
  if (!database || where === null || !isBinary(where)) {
    throw new NoSingleOperationError();
  }
  const predicates = new Map<string, Literal>();
  collectPredicates(where, from.as ?? from.table, predicates);

  const ctx: MvccContext = { dynamodb, session, signal };
  const start = await startWrite(ctx, from.table);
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
      const keyColumns = primaryColumnsOf(table);
      if (keyColumns.length === 0 || keyColumns.length !== predicates.size) {
        throw new NoSingleOperationError();
      }
      const engineColumns = toTableInfo(table).column_list;
      const keyRow: CellRow = {};
      for (const column of keyColumns) {
        const literal = predicates.get(column.column_name.toLowerCase());
        const engineColumn = engineColumns.find(
          (item) => item.name === column.column_name
        );
        if (literal === undefined || engineColumn === undefined) {
          throw new NoSingleOperationError();
        }
        if (column.mysql_type === 'DECIMAL') {
          if (!fitsDecimalExactly(column, literal)) {
            throw new NoSingleOperationError();
          }
          keyRow[column.column_name] = String(literal);
          continue;
        }
        let value: CellValue;
        try {
          value = cellConvert(literal, engineColumn, {
            strict: true,
            singleRow: true,
            ignore: false,
            timeZone: session.timeZone,
          });
        } catch (err) {
          if (err instanceof SQLError) {
            throw new NoSingleOperationError();
          }
          throw err;
        }
        if (value === null || String(value) !== String(literal)) {
          throw new NoSingleOperationError();
        }
        keyRow[column.column_name] = value;
      }
      const lookup = declaredDataKey(encoders, encodeRow(table, keyRow));
      if (isEmptyKey(lookup.attr)) {
        return undefined;
      }

      const dataTable = `_${table.dynamodb_table}`;
      const versions = await dynamodb.queryQL({
        sql: `SELECT * FROM ${escapeIdentifier(dataTable)} WHERE ${escapeIdentifier(lookup.name)} = ? AND TX_ID <= ${current.highest} ORDER BY TX_ID DESC`,
        bound: [lookup.attr],
        consistent: true,
      });
      let visible: ItemRecord | undefined;
      for (const item of versions) {
        signal.throwIfAborted();
        const txId = Number(readAttr(item, dataTable, 'TX_ID', 'N'));
        if (await isVisible(ctx, current, txId)) {
          visible = item;
          break;
        }
      }
      if (visible === undefined || visible.DELETED?.BOOL === true) {
        return undefined;
      }

      const oldKey = declaredDataKey(encoders, visible);
      const writes = secondaryWrites(
        table,
        current,
        encoders,
        visible,
        tx,
        oldKey,
        'delete'
      );
      assertItemLimit('delete', writes.rows.length + 3);
      return {
        snapshot: current,
        changes: [
          changeJson('delete', table, table.dynamodb_table, {
            [oldKey.name]: oldKey.attr,
          }),
          ...writes.changes,
        ],
        rows: [
          {
            table: dataTable,
            item: {
              [oldKey.name]: oldKey.attr,
              TX_ID: { N: String(tx) },
              DELETED: { BOOL: true },
            },
          },
          ...writes.rows,
        ],
      };
    }
  );
  return { affectedRows: committed ? 1 : 0 };
}

function collectPredicates(
  node: Binary,
  alias: string,
  predicates: Map<string, Literal>
): void {
  if (node.operator === 'AND') {
    for (const side of [node.left, node.right]) {
      if (!isBinary(side)) {
        throw new NoSingleOperationError();
      }
      collectPredicates(side, alias, predicates);
    }
    return;
  }
  if (node.operator !== '=') {
    throw new NoSingleOperationError();
  }
  const ref = isColumnRef(node.left) ? node.left : node.right;
  const literal = ref === node.left ? node.right : node.left;
  if (
    !isColumnRef(ref) ||
    !('column' in ref) ||
    typeof ref.column !== 'string'
  ) {
    throw new NoSingleOperationError();
  }
  if (ref.table !== null && ref.table !== alias) {
    throw new NoSingleOperationError();
  }
  const name = ref.column.toLowerCase();
  const value = 'value' in literal ? literal.value : undefined;
  const type = 'type' in literal ? literal.type : undefined;
  const isNumber =
    type === 'number' &&
    (typeof value === 'number' || typeof value === 'string');
  const isString =
    (type === 'single_quote_string' || type === 'double_quote_string') &&
    typeof value === 'string';
  if ((!isNumber && !isString) || predicates.has(name)) {
    throw new NoSingleOperationError();
  }
  predicates.set(name, value);
}

function isBinary(expr: unknown): expr is Binary {
  return (
    typeof expr === 'object' &&
    expr !== null &&
    'type' in expr &&
    expr.type === 'binary_expr'
  );
}

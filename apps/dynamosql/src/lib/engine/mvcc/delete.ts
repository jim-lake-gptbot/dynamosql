import { NoSingleOperationError } from '../../../error';
import { escapeIdentifier } from '../../../tools/dynamodb_helper';
import { isColumnRef } from '../../helpers/ast_helper';

import { primaryColumnsOf } from './catalog';
import { firstVisibleVersion, tableEncoders } from './storage';
import {
  assertItemLimit,
  changeJson,
  commitWithRetry,
  declaredDataKey,
  exactKeyItem,
  findCurrentTable,
  isEmptyKey,
  keyLiteral,
  secondaryWrites,
  startWrite,
} from './write';

import type { AffectedResult, DeleteParams } from '../index';
import type { MvccContext } from './storage';
import type { KeyLiteral } from './write';
import type { Binary } from 'node-sql-parser/build/mysql';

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
  const predicates = new Map<string, KeyLiteral>();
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
      const keyItem =
        keyColumns.length === predicates.size
          ? exactKeyItem(table, keyColumns, predicates, session.timeZone)
          : undefined;
      if (keyColumns.length === 0 || keyItem === undefined) {
        throw new NoSingleOperationError();
      }
      const lookup = declaredDataKey(encoders, keyItem);
      if (isEmptyKey(lookup.attr)) {
        return undefined;
      }
      const visible = await firstVisibleVersion(ctx, current, {
        sql: `SELECT * FROM ${escapeIdentifier(`_${table.dynamodb_table}`)} WHERE ${escapeIdentifier(lookup.name)} = ? AND TX_ID <= ${current.highest} ORDER BY TX_ID DESC`,
        bound: [lookup.attr],
      });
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
            table: `_${table.dynamodb_table}`,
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
  predicates: Map<string, KeyLiteral>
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
  const value = keyLiteral(literal);
  if (value === undefined || predicates.has(name)) {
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

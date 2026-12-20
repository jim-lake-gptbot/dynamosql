import { NoSingleOperationError, SQLError } from '@/error';
import { getFunctionName, walkColumnRefs } from '@/lib/helpers/ast_helper';
import type { ColumnRefInfo } from '@/lib/helpers/column_ref_helper';
import { convertValueExpression } from '@/lib/helpers/convert_partiql/convert_where';
import {
  buildSetReferences,
  evaluateDuplicateUpdate,
  lowerKeys,
} from '@/lib/helpers/duplicate_update';
import { staticCell } from '@/lib/helpers/run_value';
import { SQLJson } from '@/lib/types/sql_json';
import type { ItemRecord, NativeType } from '@/tools/dynamodb';
import {
  escapeValue,
  escapeIdentifier,
  escapeString,
  convertError,
} from '@/tools/dynamodb_helper';
import { trackFirstSeen } from '@/tools/util';

import { cellConvert } from '../helpers/cell_convert';
import { ROW_KEY } from '../index';

import { getKeyColumns, getTableInfo } from './ddl';
import {
  findKey,
  isSameCell,
  orNull,
  toAttribute,
  toCell,
} from './helpers/duplicate_attribute';
import { getRowList } from './select';
import { multipleUpdate } from './update';

import type {
  CellRow,
  InsertParams,
  AffectedResult,
  RowKey,
  UpdateItem,
} from '../index';
import type { DescribeTableCommandOutput } from '@aws-sdk/client-dynamodb';
import type {
  BaseFrom,
  Binary,
  ColumnRef,
  Function as FunctionExpr,
  From,
} from 'node-sql-parser/build/mysql';

interface SingleCallSet {
  column: string;
  set?: unknown;
  add?: number;
}

export async function insertRowList(
  input: InsertParams
): Promise<AffectedResult> {
  const params = { ...input };
  if (params.list.length > 0) {
    const table_info = await params.dynamodb.getTableCached(
      params.table,
      params.signal
    );
    const numeric_keys = getKeyColumns(table_info.Table ?? {}).filter(
      (column) => column.mysqlType === 'DOUBLE'
    );
    const flags = {
      strict: params.session.strictMode,
      singleRow: params.single_row ?? false,
      ignore: !!params.is_ignore,
      timeZone: params.session.timeZone,
    };
    params.list = params.list.map((row) => {
      const converted = { ...row };
      for (const column of numeric_keys) {
        const name = findKey(row, column.name);
        const cell = row[name];
        if (cell !== undefined) {
          converted[name] = cellConvert(cell, column, flags);
        }
      }
      return converted;
    });
  }
  try {
    return await _insertRowList(params);
  } catch (err: unknown) {
    const set = params.on_duplicate_update;
    if (!(err instanceof NoSingleOperationError) || !set) {
      throw err;
    }
    const {
      dynamodb,
      session,
      signal,
      database,
      table,
      list,
      is_ignore,
      single_row,
      transaction,
    } = params;
    const { primary_key, column_list } = await getTableInfo({
      dynamodb,
      database,
      table,
      session,
      signal,
    });
    const from = { db: database, table, as: null } as unknown as BaseFrom;
    const unique_rows = [
      ...new Map(list.map((row) => [_keyOf(row, primary_key), row])).values(),
    ];
    const [first_key] = primary_key;
    const where = (
      first_key !== undefined && primary_key.length === 1
        ? {
            type: 'binary_expr',
            operator: 'IN',
            left: _columnRef(first_key),
            right: {
              type: 'expr_list',
              value: unique_rows.map((row) => _literalFor(row, first_key)),
            },
          }
        : _chain(
            'OR',
            unique_rows.map((row) =>
              _chain(
                'AND',
                primary_key.map((key) => ({
                  type: 'binary_expr',
                  operator: '=',
                  left: _columnRef(key),
                  right: _literalFor(row, key),
                }))
              )
            )
          )
    ) as Binary;
    const columnRefMap = new Map<ColumnRef, ColumnRefInfo>();
    walkColumnRefs(where, (ref) => {
      columnRefMap.set(ref as ColumnRef, { from });
    });

    const { sourceMap } = await getRowList({
      dynamodb,
      session,
      signal,
      transaction,
      list: [from],
      where,
      requestSets: new Map<From, Set<string>>([[from, new Set<string>()]]),
      requestAll: new Map<From, boolean>([[from, true]]),
      columnRefMap,
      rowKeyFroms: new Set([from]),
    });
    const state = new Map<
      string,
      { cur: CellRow; changed: CellRow; key: RowKey | null }
    >();
    for await (const batch of sourceMap.get(from) ?? []) {
      signal.throwIfAborted();
      for (const item of batch) {
        const { [ROW_KEY]: row_key, ...cur } = item;
        state.set(_keyOf(cur, primary_key), {
          cur,
          changed: {},
          key: row_key ?? null,
        });
      }
    }

    let affectedRows = 0;
    for (const row of list) {
      signal.throwIfAborted();
      const entry = state.get(_keyOf(row, primary_key));
      if (!entry) {
        state.set(_keyOf(row, primary_key), {
          cur: { ...row },
          changed: {},
          key: null,
        });
        affectedRows += 1;
        continue;
      }
      let changed = false;
      const values = await evaluateDuplicateUpdate({
        session,
        signal,
        set,
        existing: entry.cur,
        inserted: row,
        columns: column_list,
        isIgnore: is_ignore,
      });
      for (const { column: name, value } of values) {
        const attr = findKey(entry.cur, name);
        if (!isSameCell(entry.cur[attr], value)) {
          changed = true;
          entry.changed[attr] = value;
        }
        entry.cur[attr] = value;
      }
      affectedRows += changed ? 2 : 1;
    }

    const update_list: UpdateItem[] = [];
    for (const entry of state.values()) {
      if (entry.key !== null && Object.keys(entry.changed).length > 0) {
        update_list.push({
          key: entry.key,
          set_list: Object.entries(entry.changed).map(([column, value]) => ({
            column,
            value,
          })),
        });
      }
    }
    if (update_list.length > 0) {
      await multipleUpdate({
        dynamodb,
        session,
        transaction,
        list: [{ database, table, update_list }],
        signal,
      });
    }
    const insert_list = [...state.values()]
      .filter((entry) => entry.key === null)
      .map((entry) => entry.cur);
    if (insert_list.length > 0) {
      await _insertRowList({
        dynamodb,
        session,
        signal,
        database,
        table,
        list: insert_list,
        is_ignore,
        single_row,
        transaction,
      });
    }
    return { affectedRows };
  }
}

async function _insertRowList(params: InsertParams): Promise<AffectedResult> {
  if (params.list.length === 0) {
    return { affectedRows: 0 };
  }
  const table_info = await params.dynamodb.getTableCached(
    params.table,
    params.signal
  );
  const key_names = (table_info.Table?.KeySchema ?? []).map((k) =>
    (k.AttributeName ?? '').toLowerCase()
  );
  const has_null_key = params.list.some((row) =>
    Object.entries(row).some(
      ([name, cell]) => cell === null && key_names.includes(name.toLowerCase())
    )
  );
  if (has_null_key) {
    throw new SQLError('ER_BAD_NULL_ERROR');
  }
  if (params.duplicate_mode === 'update' && params.on_duplicate_update) {
    const { dynamodb, session, signal, database, table, list } = params;
    const set = params.on_duplicate_update;
    const key_list = (table_info.Table?.KeySchema ?? []).map(
      (key) => key.AttributeName ?? ''
    );
    for (const item of set) {
      if (
        key_list.some((key) => key.toLowerCase() === item.column.toLowerCase())
      ) {
        throw new SQLError('unsupported');
      }
    }
    const from = { db: database, table, as: null } as unknown as BaseFrom;
    const columnRefMap = buildSetReferences(set, from);

    const plans = list.map((row) => {
      const insert_row = lowerKeys(row);
      return set.map((item): SingleCallSet | undefined => {
        const inserted = orNull(row[findKey(row, item.column)]);
        if (!hasExistingRef(item.value)) {
          const value = staticCell(item.value, {
            session,
            signal,
            insertRow: insert_row,
          });
          if (!value) {
            return undefined;
          }
          return isSameCell(inserted, value.value)
            ? { column: item.column, set: toJsonNative(value.value) }
            : undefined;
        }
        const expr = item.value as Binary;
        const is_increment =
          (expr.operator === '+' || expr.operator === '-') &&
          'type' in expr.left &&
          expr.left.type === 'column_ref' &&
          String(expr.left.column).toLowerCase() ===
            item.column.toLowerCase() &&
          !hasExistingRef(expr.right);
        if (!is_increment) {
          return undefined;
        }
        const amount = staticCell(expr.right, {
          session,
          signal,
          insertRow: insert_row,
        });
        if (!amount || amount.value === null) {
          return undefined;
        }
        const delta =
          expr.operator === '+' ? Number(amount.value) : -Number(amount.value);
        return inserted !== null && delta === Number(inserted)
          ? { column: item.column, add: delta }
          : undefined;
      });
    });

    if (plans.every((plan) => plan.every((item) => item !== undefined))) {
      let affectedRows = 0;
      for (let i = 0; i < list.length; i++) {
        signal.throwIfAborted();
        const row = list[i] ?? {};
        const plan = plans[i] ?? [];
        const key: ItemRecord = {};
        for (const name of key_list) {
          key[name] = toAttribute(orNull(row[findKey(row, name)]));
        }
        const attr_names: Record<string, string> = {};
        const attr_values: ItemRecord = {};
        const sets: string[] = [];
        const adds: string[] = [];
        let index = 0;
        for (const item of plan) {
          const name = `#n${index}`;
          const value = `:v${index}`;
          index++;
          attr_names[name] = item.column;
          if (item.add !== undefined) {
            attr_values[value] = { N: String(item.add) };
            adds.push(`${name} ${value}`);
          } else if (item.set !== undefined) {
            attr_values[value] = toAttribute(item.set);
            sets.push(`${name} = ${value}`);
          }
        }
        for (const name of Object.keys(row)) {
          const is_set = plan.some(
            (item) => item.column.toLowerCase() === name.toLowerCase()
          );
          if (is_set || key_list.includes(name)) {
            continue;
          }
          const attr_name = `#n${index}`;
          const value = `:v${index}`;
          index++;
          attr_names[attr_name] = name;
          const cell = orNull(row[name]);
          attr_values[value] = toAttribute(toJsonNative(cell));
          sets.push(`${attr_name} = if_not_exists(${attr_name}, ${value})`);
        }
        const clauses = [
          sets.length > 0 ? `SET ${sets.join(', ')}` : '',
          adds.length > 0 ? `ADD ${adds.join(', ')}` : '',
        ];
        const old = await dynamodb.updateItem(
          {
            table,
            key,
            expression: clauses.filter(Boolean).join(' '),
            names: attr_names,
            values: attr_values,
          },
          signal
        );
        if (!old) {
          affectedRows += 1;
          continue;
        }
        const changed = plan.some((item) =>
          item.add !== undefined
            ? item.add !== 0
            : item.set !== undefined &&
              !isSameCell(toCell(old[findKey(old, item.column)]), item.set)
        );
        affectedRows += changed ? 2 : 1;
      }
      return { affectedRows };
    }

    const keys = list.map((row) =>
      key_list.map((key) => String(orNull(row[findKey(row, key)]))).join('|')
    );
    if (new Set(keys).size !== keys.length) {
      throw new NoSingleOperationError();
    }
    const update_sql = list.map((row) => {
      const sets = set.map((item) => {
        const expr = item.value;
        if (
          'type' in expr &&
          (expr.type === 'single_quote_string' ||
            expr.type === 'double_quote_string')
        ) {
          return `${escapeIdentifier(item.column)} = ${escapeValue(toJsonNative(expr.value))}`;
        }
        const result = convertValueExpression(expr, {
          session,
          signal,
          from,
          columnRefMap,
        });
        if (result.err) {
          throw new NoSingleOperationError();
        }
        return `${escapeIdentifier(item.column)} = ${result.value ?? 'NULL'}`;
      });
      const key_cond = key_list
        .map(
          (key) =>
            `${escapeIdentifier(key)} = ${escapeValue(orNull(row[findKey(row, key)]))}`
        )
        .join(' AND ');
      return `UPDATE ${escapeIdentifier(table)} SET ${sets.join(', ')} WHERE ${key_cond}`;
    });
    const missing_rows: CellRow[] = [];
    try {
      await dynamodb.batchQL(update_sql, signal);
    } catch (err: unknown) {
      if (!Array.isArray(err)) {
        throw err;
      }
      err.forEach((item_err: Error | undefined, i: number) => {
        if (item_err?.message !== 'cond_fail') {
          throw item_err;
        }
        const row = list[i];
        if (row) {
          missing_rows.push(row);
        }
      });
    }
    if (missing_rows.length > 0) {
      await dynamodb.batchQL(
        missing_rows.map(
          (row) =>
            `INSERT INTO ${escapeIdentifier(table)} VALUE ${_escapeItem(row, key_names)}`
        ),
        signal
      );
    }
    const updated = list.length - missing_rows.length;
    return { affectedRows: updated * 2 + missing_rows.length };
  } else if (params.duplicate_mode) {
    return _insertIgnoreReplace(params, key_names);
  } else {
    return _insertNoIgnore(params, key_names);
  }
}

function _columnRef(name: string) {
  return { type: 'column_ref', table: null, column: name };
}

function _literalFor(row: CellRow, name: string) {
  const cell = row[findKey(row, name)];
  return typeof cell === 'number' || typeof cell === 'bigint'
    ? { type: 'number', value: Number(cell) }
    : {
        type: 'single_quote_string',
        value: String(cell).replaceAll("'", "''"),
      };
}

function _chain(operator: string, items: unknown[]) {
  return items.reduce((left, right) => ({
    type: 'binary_expr',
    operator,
    left,
    right,
  }));
}

function _keyOf(record: CellRow, primary_key: readonly string[]) {
  return primary_key
    .map((key) => String(record[findKey(record, key)]))
    .join('|');
}

function hasExistingRef(node: unknown): boolean {
  if (typeof node !== 'object' || node === null) {
    return false;
  }
  if ('type' in node && node.type === 'column_ref') {
    return true;
  }
  if ('type' in node && node.type === 'function' && 'name' in node) {
    const name = getFunctionName(node.name as FunctionExpr['name']);
    if (name.toLowerCase() === 'values') {
      return false;
    }
  }
  return Object.values(node).some(hasExistingRef);
}

async function _insertIgnoreReplace(
  params: InsertParams,
  key_names: string[]
): Promise<AffectedResult> {
  const { dynamodb, duplicate_mode, table, signal } = params;
  let list = params.list;
  let affectedRows: number;

  if (list.length > 1) {
    try {
      const result: DescribeTableCommandOutput = await dynamodb.getTableCached(
        table,
        signal
      );
      if (!result.Table?.KeySchema) {
        throw new Error('Invalid table schema');
      }
      const key_list = result.Table.KeySchema.map((k) => {
        if (!k.AttributeName) {
          throw new Error('Invalid table schema');
        }
        return k.AttributeName;
      });
      const track = new Map();
      if (duplicate_mode === 'replace') {
        list.reverse();
      }
      list = list.filter((row) =>
        trackFirstSeen(
          track,
          key_list.map((key) => row[key])
        )
      );
      if (duplicate_mode === 'replace') {
        list.reverse();
      }
    } catch (err: unknown) {
      if (err instanceof Error) {
        if (
          err.name === 'ResourceNotFoundException' ||
          err.message.toLowerCase().includes('resource not found')
        ) {
          throw new SQLError({ err: 'table_not_found', args: [table] });
        }
      }
      throw err;
    }
  }

  if (duplicate_mode === 'ignore') {
    affectedRows = list.length;
    const sql_list = list.map(
      (item) =>
        `INSERT INTO ${escapeIdentifier(table)} VALUE ${_escapeItem(item, key_names)}`
    );

    try {
      await dynamodb.batchQL(sql_list, signal);
    } catch (err: unknown) {
      if (err instanceof Error) {
        if (
          err.name === 'ResourceNotFoundException' ||
          err.message.toLowerCase().includes('resource not found')
        ) {
          throw new SQLError({ err: 'table_not_found', args: [table] });
        }
        if (err.name === 'ValidationException') {
          throw new SQLError({
            err: 'dup_table_insert',
            sqlMessage: err.message,
            cause: err,
          });
        }
      }
      if (Array.isArray(err)) {
        let thrownError: Error | undefined;
        err.forEach((item_err) => {
          if (item_err.Code === 'DuplicateItem') {
            affectedRows--;
          } else {
            affectedRows--;
            const converted = convertError(item_err);
            thrownError ??=
              converted instanceof Error
                ? converted
                : new Error(String(converted));
          }
        });
        if (thrownError) {
          throw thrownError;
        }
      } else {
        throw err;
      }
    }
  } else {
    const nativeList = list.map((row) => _fixupItem(row, key_names));
    const opts = { table, list: nativeList };
    await dynamodb.putItems(opts, signal);
    affectedRows = list.length;
  }
  return { affectedRows };
}

interface CancellationReason {
  Code?: string;
  Message?: string;
}

interface ErrorWithCancellationReasons extends Error {
  CancellationReasons?: CancellationReason[];
}

function hasCancellationReasons(
  err: Error
): err is ErrorWithCancellationReasons {
  return (
    'CancellationReasons' in err &&
    Array.isArray((err as ErrorWithCancellationReasons).CancellationReasons)
  );
}

async function _insertNoIgnore(
  params: InsertParams,
  key_names: string[]
): Promise<AffectedResult> {
  const { dynamodb, table, list, signal } = params;
  const sql_list = list.map(
    (item) =>
      `INSERT INTO ${escapeIdentifier(table)} VALUE ${_escapeItem(item, key_names)}`
  );

  try {
    await dynamodb.transactionQL(sql_list, signal);
    return { affectedRows: list.length };
  } catch (err: unknown) {
    if (err instanceof Error) {
      if (
        err.name === 'TransactionCanceledException' &&
        hasCancellationReasons(err) &&
        err.CancellationReasons
      ) {
        const cancellationReasons = err.CancellationReasons;
        for (let i = 0; i < cancellationReasons.length; i++) {
          const reason = cancellationReasons[i];
          if (reason?.Code === 'ResourceNotFound') {
            throw new SQLError({ err: 'table_not_found', args: [table] });
          } else if (reason?.Code === 'DuplicateItem') {
            const item = list[i];
            if (item) {
              throw new SQLError({
                err: 'dup_table_insert',
                args: [table, _fixupItem(item, key_names)],
              });
            }
          } else if (reason?.Code !== 'None') {
            throw new SQLError({
              err: 'unsupported',
              message: reason?.Message,
            });
          }
        }
      } else if (err.name === 'ValidationException') {
        throw new SQLError({
          err: 'dup_table_insert',
          sqlMessage: err.message,
          cause: err,
        });
      }

      const errStr = err.message.toLowerCase();
      if (
        err.name === 'ResourceNotFoundException' ||
        errStr.includes('resource not found') ||
        errStr.includes('requested resource not found')
      ) {
        throw new SQLError({ err: 'table_not_found', args: [table] });
      }
    }

    throw err;
  }
}

export function toJsonNative(value: unknown): unknown {
  const node: unknown = value instanceof SQLJson ? value.node : value;
  if (
    typeof node === 'object' &&
    node !== null &&
    'type' in node &&
    node.type === 'Buffer' &&
    'data' in node &&
    Array.isArray(node.data)
  ) {
    return Buffer.from(node.data);
  }
  if (typeof node !== 'string' || value instanceof SQLJson) {
    return node;
  }
  if (/^-?\d+(\.\d+)?([eE][+-]?\d+)?$/.test(node)) {
    return Number(node);
  }
  if (!/^["[{]/.test(node)) {
    return node;
  }
  try {
    return JSON.parse(node);
  } catch {
    return node;
  }
}

function _fixupItem(row: CellRow, key_names: string[]): NativeType {
  const result: Record<string, NativeType> = {};
  for (const key in row) {
    const cell = row[key];
    if (cell !== undefined) {
      result[key] = (
        key_names.includes(key.toLowerCase()) ? cell : toJsonNative(cell)
      ) as NativeType;
    }
  }
  return result;
}

function _escapeItem(item: CellRow, key_names: string[]): string {
  let s = '{ ';
  s += Object.keys(item)
    .map((key) => {
      const value = key_names.includes(key.toLowerCase())
        ? item[key]
        : toJsonNative(item[key]);
      return `'${escapeString(key)}': ${escapeValue(value)}`;
    })
    .join(', ');
  s += ' }';
  return s;
}

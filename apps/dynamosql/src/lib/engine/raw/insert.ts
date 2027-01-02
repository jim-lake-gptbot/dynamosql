import { logger } from '@dynamosql/shared';

import { NoSingleOperationError, SQLError } from '@/error';
import { ensureDynamodb } from '@/lib/engine/helpers/ensure_dynamodb';
import type { BoundValueNode } from '@/lib/expression/value/leaf_values';
import { getFunctionName, walkColumnRefs } from '@/lib/helpers/ast_helper';
import type { ColumnRefInfo } from '@/lib/helpers/column_ref_helper';
import { toAttributeValue } from '@/lib/helpers/convert_dynamo_expression/attribute_value';
import { createExpressionBuilder } from '@/lib/helpers/convert_dynamo_expression/builder';
import { attributeOf } from '@/lib/helpers/convert_dynamo_expression/convert_expression';
import {
  buildSetReferences,
  lowerKeys,
  prepareDuplicateUpdate,
} from '@/lib/helpers/duplicate_update';
import type { DuplicateUpdatePlan } from '@/lib/helpers/duplicate_update';
import { staticCell } from '@/lib/helpers/run_value';
import { SQLDecimal } from '@/lib/types/sql_decimal';
import { SQLJson } from '@/lib/types/sql_json';
import type {
  ItemRecord,
  NativeType,
  TransactWriteEntry,
} from '@/tools/dynamodb';
import { nativeToValue, safeConvertError } from '@/tools/dynamodb_helper';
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
import type {
  AttributeValue,
  DescribeTableCommandOutput,
} from '@aws-sdk/client-dynamodb';
import type {
  BaseFrom,
  Binary,
  ColumnRef,
  Function as FunctionExpr,
  From,
} from 'node-sql-parser/build/mysql';

const MAX_INSERT_ROWS = 100;

function _checkRowLimit(list: CellRow[]): void {
  if (list.length > MAX_INSERT_ROWS) {
    throw new SQLError({
      err: 'unsupported',
      message: `raw INSERT of more than ${MAX_INSERT_ROWS} rows`,
    });
  }
}

interface SingleCallSet {
  column: string;
  set?: unknown;
  add?: number;
}

export async function insertRowList(
  input: InsertParams
): Promise<AffectedResult> {
  ensureDynamodb(input);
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
      {
        cur: CellRow;
        original: CellRow;
        touched: Set<string>;
        key: RowKey | null;
      }
    >();
    for await (const batch of sourceMap.get(from) ?? []) {
      signal.throwIfAborted();
      for (const item of batch) {
        const { [ROW_KEY]: row_key, ...cur } = item;
        state.set(_keyOf(cur, primary_key), {
          cur,
          original: { ...cur },
          touched: new Set<string>(),
          key: row_key ?? null,
        });
      }
    }

    let affectedRows = 0;
    let duplicatePlan: DuplicateUpdatePlan | undefined;
    for (const row of list) {
      signal.throwIfAborted();
      const entry = state.get(_keyOf(row, primary_key));
      if (!entry) {
        state.set(_keyOf(row, primary_key), {
          cur: { ...row },
          original: {},
          touched: new Set<string>(),
          key: null,
        });
        affectedRows += 1;
        continue;
      }
      duplicatePlan ??= prepareDuplicateUpdate({
        session,
        signal,
        set,
        columns: column_list,
        isIgnore: is_ignore,
      });
      const evaluated = duplicatePlan.evaluate(entry.cur, row);
      const values = evaluated instanceof Promise ? await evaluated : evaluated;
      const before: Record<string, CellRow[string] | undefined> = {};
      for (const { column: name, value } of values) {
        const attr = findKey(entry.cur, name);
        if (!(attr in before)) {
          before[attr] = entry.cur[attr];
        }
        entry.touched.add(attr);
        entry.cur[attr] = value;
      }
      const changed = Object.entries(before).some(
        ([attr, old]) => !isSameCell(old, entry.cur[attr])
      );
      affectedRows += changed ? 2 : 1;
    }

    const update_list: UpdateItem[] = [];
    for (const entry of state.values()) {
      if (entry.key === null) {
        continue;
      }
      const set_list = [...entry.touched].flatMap((attr) => {
        const value = entry.cur[attr];
        return value !== undefined && !isSameCell(entry.original[attr], value)
          ? [{ column: attr, value }]
          : [];
      });
      if (set_list.length > 0) {
        update_list.push({ key: entry.key, set_list });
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
  ensureDynamodb(params);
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
  const key_attr = table_info.Table?.KeySchema?.[0]?.AttributeName ?? '';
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
          const setValue = toJsonNative(value.value);
          return isSameCell(inserted, value.value)
            ? { column: item.column, set: setValue }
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

    _checkRowLimit(list);
    const keys = list.map((row) =>
      key_list.map((key) => String(orNull(row[findKey(row, key)]))).join('|')
    );
    if (new Set(keys).size !== keys.length) {
      throw new NoSingleOperationError();
    }
    const requests = list.map((row) => {
      const key: ItemRecord = {};
      for (const name of key_list) {
        key[name] = toAttribute(orNull(row[findKey(row, name)]));
      }
      const builder = createExpressionBuilder();
      const sets = set.map((item) => {
        const expr = item.value;
        const name = builder.name(item.column);
        if (!('type' in expr)) {
          throw new NoSingleOperationError();
        }
        if (expr.type === 'column_ref') {
          const source = attributeOf(expr, { from, columnRefMap });
          if (source === null) {
            throw new NoSingleOperationError();
          }
          return `${name} = ${builder.name(source)}`;
        }
        let value: AttributeValue | undefined;
        if (
          expr.type === 'single_quote_string' ||
          expr.type === 'double_quote_string'
        ) {
          value = toAttributeValue(toJsonNative(expr.value));
        } else if (expr.type === 'number' && 'value' in expr) {
          value = { N: String(expr.value) };
        } else if (
          expr.type === 'bool' &&
          'value' in expr &&
          typeof expr.value === 'boolean'
        ) {
          value = { BOOL: expr.value };
        } else if (expr.type === 'null') {
          value = { NULL: true };
        } else if ((expr.type as string) === 'bound_value') {
          const bound = (expr as unknown as BoundValueNode).value;
          value =
            typeof bound === 'string' ||
            typeof bound === 'number' ||
            bound === null
              ? toAttributeValue(bound)
              : undefined;
        }
        if (value === undefined) {
          throw new NoSingleOperationError();
        }
        return `${name} = ${builder.value(value)}`;
      });
      return {
        key,
        expression: `SET ${sets.join(', ')}`,
        names: builder.names,
        values: builder.values,
        condition: `attribute_exists(${builder.name(key_attr)})`,
      };
    });
    const update_results = await Promise.allSettled(
      requests.map((request) =>
        dynamodb.updateItem(
          { table, ...request, returnOnConditionFail: 'ALL_OLD' },
          signal
        )
      )
    );
    const missing_rows: CellRow[] = [];
    for (const [i, result] of update_results.entries()) {
      if (result.status === 'fulfilled') {
        continue;
      }
      const err: unknown = result.reason;
      if (
        err instanceof Error &&
        (err.message === 'cond_fail' ||
          err.name === 'ConditionalCheckFailedException')
      ) {
        const row = list[i];
        if (row) {
          missing_rows.push(row);
        }
        continue;
      }
      _throwStatementError(err);
    }
    if (missing_rows.length > 0) {
      const insert_results = await Promise.allSettled(
        missing_rows.map((row) => {
          const value = nativeToValue(_fixupItem(row, key_names));
          return dynamodb.putItem(
            {
              table,
              item: 'M' in value && value.M ? value.M : {},
              condition: 'attribute_not_exists(#key_attr)',
              names: { '#key_attr': key_attr },
            },
            signal
          );
        })
      );
      for (const result of insert_results) {
        if (result.status === 'rejected') {
          _throwStatementError(result.reason);
        }
      }
    }
    const updated = list.length - missing_rows.length;
    return { affectedRows: updated * 2 + missing_rows.length };
  } else if (params.duplicate_mode) {
    return _insertIgnoreReplace(params, key_names, key_attr);
  } else {
    return _insertNoIgnore(params, key_names, key_attr);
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
  key_names: string[],
  key_attr: string
): Promise<AffectedResult> {
  ensureDynamodb(params);
  const { dynamodb, duplicate_mode, table, signal } = params;
  let list = params.list;
  let affectedRows: number;

  if (duplicate_mode === 'ignore') {
    _checkRowLimit(list);
  }
  if (list.length > 1) {
    try {
      const result: DescribeTableCommandOutput = await dynamodb.getTableCached(
        table,
        signal
      );
      if (!result.Table?.KeySchema) {
        logger.error(
          'raw_engine.insertRowList: partial describe:',
          table,
          result.Table?.TableStatus
        );
        throw new Error('Invalid table schema');
      }
      const key_list = result.Table.KeySchema.map((k) => {
        if (!k.AttributeName) {
          logger.error(
            'raw_engine.insertRowList: keyless schema entry:',
            table
          );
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
    const items = list.map((row) => {
      const value = nativeToValue(_fixupItem(row, key_names));
      return 'M' in value && value.M ? value.M : {};
    });
    const results = await Promise.allSettled(
      items.map((item) =>
        dynamodb.putItem(
          {
            table,
            item,
            condition: 'attribute_not_exists(#key_attr)',
            names: { '#key_attr': key_attr },
          },
          signal
        )
      )
    );
    affectedRows = list.length;
    for (const result of results) {
      if (result.status === 'fulfilled') {
        continue;
      }
      const err: unknown = result.reason;
      if (
        err instanceof Error &&
        err.name === 'ConditionalCheckFailedException'
      ) {
        affectedRows--;
        continue;
      }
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
      const converted = safeConvertError(err);
      throw converted instanceof Error
        ? converted
        : new Error(String(converted));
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
  key_names: string[],
  key_attr: string
): Promise<AffectedResult> {
  ensureDynamodb(params);
  const { dynamodb, table, list, signal } = params;
  _checkRowLimit(list);
  const items: TransactWriteEntry[] = list.map((row) => {
    const value = nativeToValue(_fixupItem(row, key_names));
    return {
      put: {
        table,
        item: 'M' in value && value.M ? value.M : {},
        condition: 'attribute_not_exists(#key_attr)',
        names: { '#key_attr': key_attr },
      },
    };
  });

  try {
    await dynamodb.transactWriteItems(items, signal);
    return { affectedRows: list.length };
  } catch (rawErr: unknown) {
    const err = safeConvertError(rawErr);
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
          } else if (reason?.Code === 'ConditionalCheckFailed') {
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
  if (node instanceof SQLDecimal) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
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

function _throwStatementError(err: unknown): never {
  if (err instanceof Error && err.name === 'ValidationException') {
    throw safeConvertError({ Code: 'ValidationError', Message: err.message });
  }
  throw safeConvertError(err);
}

import { SQLError } from '@/error';
import type { SourceRow } from '@/lib/handler_types';
import { getFunctionName, isSelectSubquery } from '@/lib/helpers/ast_helper';
import {
  decimalFromValue,
  MAX_NARROW_PRECISION,
} from '@/lib/helpers/exact_decimal';
import {
  convertDate,
  convertDateTime,
  convertString,
  convertTime,
  getDecimals,
  stringToTime,
} from '@/lib/helpers/sql_conversion';
import { MAX_TIME_SECONDS } from '@/lib/types/sql_time';
import type { MysqlValue } from '@/lib/types/value_type';
import { toBigInt } from '@/tools/safe_convert';

import { unescapeLiteral } from '../evaluate';
import { getExprMysqlType } from '../mysql_type/mysql_type_expression';

import { AggregateFunctions } from './aggregates';
import { castHandler } from './cast';
import { isWindowOver } from './frame';
import { caseHandler } from './func_compare';
import { extractHandler } from './func_extract';
import { unaryHandler } from './func_is';
import { FunctionHandlers } from './functions';
import {
  assignHandler,
  bitLiteralHandler,
  hexLiteralHandler,
  naturalStringHandler,
  variableHandler,
} from './leaf_values';
import { OperatorHandlers } from './operators';
import { compileWindow } from './windows';

import type { EvaluationState, GetValueResult } from '../evaluate';
import type { CastNode } from './cast';
import type { AssignNode, BoundValueNode, LiteralNode } from './leaf_values';
import type { AsyncOperand, CompileState, SyncGetValueResult } from './types';
import type {
  AggrFunc,
  Binary,
  Case,
  ColumnRefItem,
  ExtractFunc,
  Function as FunctionExpr,
  Unary,
  Var,
} from 'node-sql-parser/build/mysql';

async function resolveOperands(
  operands: AsyncOperand[],
  state: EvaluationState,
  row: SourceRow
): Promise<void> {
  const values: MysqlValue[] = [];
  for (const operand of operands) {
    values.push(await operand.func(state, row));
  }
  operands.forEach((operand, index) => {
    operand.slot.value = values[index] ?? null;
  });
}

export function feedAccumulator<
  T extends { add(state: EvaluationState, row: SourceRow): void },
>(
  operands: AsyncOperand[]
): (
  accumulator: T,
  state: EvaluationState,
  row: SourceRow
) => void | Promise<void> {
  if (operands.length === 0) {
    return (accumulator, state, row) => {
      accumulator.add(state, row);
    };
  }
  return async (accumulator, state, row) => {
    await resolveOperands(operands, state, row);
    accumulator.add(state, row);
  };
}

export function compileAsync(
  expr: unknown,
  state: EvaluationState
): GetValueResult {
  return getValueAsync(expr, { ...state, operands: [], scope: null });
}

function compileNode(expr: unknown, state: CompileState): GetValueResult {
  if (isSelectSubquery(expr) && state.subqueryValues?.has(expr)) {
    return {
      kind: 'static',
      value: state.subqueryValues.get(expr)?.value ?? null,
    };
  }
  if (typeof expr !== 'object' || expr === null || !('type' in expr)) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  switch (expr.type) {
    case 'null':
      return { kind: 'static', value: null };
    case 'bool':
      return { kind: 'static', value: 'value' in expr && expr.value ? 1 : 0 };
    case 'var':
      return variableHandler(expr as Var, state);
    case 'assign':
      return assignHandler(expr as unknown as AssignNode, state);
    case 'hex_string':
    case 'full_hex_string':
      return hexLiteralHandler(expr as unknown as LiteralNode);
    case 'bit_string':
      return bitLiteralHandler(expr as unknown as LiteralNode);
    case 'natural_string':
      return naturalStringHandler(expr as unknown as LiteralNode);
    case 'single_quote_string':
    case 'double_quote_string': {
      const quote = expr.type === 'single_quote_string' ? "'" : '"';
      return {
        kind: 'static',
        value: unescapeLiteral(
          String('value' in expr ? expr.value : ''),
          quote
        ),
      };
    }
    case 'time': {
      const text = String('value' in expr ? expr.value : '');
      const value = convertTime({
        value: text,
        decimals: getDecimals(text, 6),
      });
      const parsed = stringToTime(text);
      if (
        value === null ||
        parsed === undefined ||
        Math.abs(parsed) > MAX_TIME_SECONDS
      ) {
        throw new SQLError({ err: 'ER_WRONG_VALUE', args: ['TIME', text] });
      }
      return { kind: 'static', value };
    }
    case 'date':
    case 'timestamp': {
      const text = String('value' in expr ? expr.value : '');
      const { timeZone } = state.session;
      const decimals = getDecimals(text, 6);
      const value =
        expr.type === 'date'
          ? convertDate({ value: text, timeZone })
          : convertDateTime({ value: text, decimals, timeZone });
      const trimmed = text.trim();
      const hasTimePart =
        /[ T]\d/.test(trimmed) ||
        /^\d{12}(\.\d*)?$|^\d{14}(\.\d*)?$/.test(trimmed);
      const rejected = expr.type === 'date' ? hasTimePart : !hasTimePart;
      if (value === null || rejected) {
        throw new SQLError({
          err: 'ER_WRONG_VALUE',
          args: [expr.type.toUpperCase(), text],
        });
      }
      return { kind: 'static', value };
    }
    case 'bigint': {
      const value = toBigInt('value' in expr ? expr.value : null);
      if (value === null) {
        throw new SQLError({
          err: 'ER_ILLEGAL_VALUE_FOR_TYPE',
          args: ['value' in expr ? expr.value : null],
        });
      }
      return { kind: 'static', value };
    }
    case 'number': {
      if (!('value' in expr)) {
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
      const text = String(expr.value);
      const [whole = '', fraction = ''] = text.replace(/^[+-]/, '').split('.');
      const isDecimal = text.includes('.') && !/e/i.test(text);
      const precision = Math.max(1, whole.length) + fraction.length;
      if (isDecimal && precision > MAX_NARROW_PRECISION) {
        const value = decimalFromValue(text, precision, fraction.length, false);
        return { kind: 'static', value };
      }
      return { kind: 'static', value: Number(expr.value) };
    }
    case 'bound_value': {
      return { kind: 'static', value: (expr as BoundValueNode).value };
    }
    case 'column_ref': {
      const column = expr as ColumnRefItem;
      const name = String(column.column);
      const refInfo = state.columnRefMap?.get(column);
      const resultIndex = refInfo?.resultIndex;
      if (
        resultIndex !== undefined &&
        resultIndex >= 0 &&
        state.beforeProjection &&
        refInfo?.column
      ) {
        return getValueAsync(refInfo.column.expr, state);
      }
      if (resultIndex !== undefined && resultIndex >= 0) {
        return {
          kind: 'row',
          func: (_state, row) => row.result?.[resultIndex] ?? null,
        };
      }
      const from = refInfo?.from;
      if (!from) {
        throw new SQLError({ err: 'column_not_found', args: [name] });
      }
      const columnName =
        state.tableInfoMap?.get(from)?.isCaseSensitive === false
          ? name.toLowerCase()
          : name;
      return {
        kind: 'row',
        func: (_state, row) => row.source.get(from)?.[columnName] ?? null,
      };
    }
    case 'function': {
      const func = expr as FunctionExpr;
      if (isWindowOver((func as { over?: unknown }).over)) {
        return compileWindow(func, state);
      }
      const handler =
        FunctionHandlers[getFunctionName(func.name).toLowerCase()];
      if (!handler) {
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
      return handler(func, state);
    }
    case 'extract':
      return extractHandler(expr as ExtractFunc, state);
    case 'case':
      return caseHandler(expr as Case, state);
    case 'cast':
      return castHandler(expr as CastNode, state);
    case 'binary_expr': {
      const binary = expr as Binary;
      const handler = OperatorHandlers[binary.operator.toUpperCase()];
      if (!handler) {
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
      return handler(binary, state);
    }
    case 'unary_expr':
      return unaryHandler(expr as Unary, state);
    case 'aggr_func': {
      const aggr = expr as AggrFunc;
      if (isWindowOver((aggr as { over?: unknown }).over)) {
        return compileWindow(aggr, state);
      }
      const { aggregates } = state;
      if (!aggregates || state.scope === 'aggregate') {
        throw new SQLError({ err: 'ER_INVALID_GROUP_FUNC_USE' });
      }
      const compile = AggregateFunctions[aggr.name.toLowerCase()];
      if (!compile) {
        throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
      }
      const inner: CompileState = {
        ...state,
        operands: [],
        scope: 'aggregate',
      };
      const create = compile(aggr, inner);
      const slot = aggregates.length;
      aggregates.push({
        node: aggr,
        create,
        add: feedAccumulator(inner.operands),
      });
      return {
        kind: 'row',
        func: (_state, row) => row.aggValues?.[slot] ?? null,
      };
    }
    default:
      throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
}

export function getValueAsync(
  expr: unknown,
  state: CompileState
): GetValueResult {
  const outerOperands = state.operands;
  state.operands = [];
  let result = compileNode(expr, state);
  if (
    (expr as { collate?: unknown }).collate &&
    getExprMysqlType(expr, state).type === 'LONGTEXT'
  ) {
    const { timeZone } = state.session;
    if (result.kind === 'static') {
      result = {
        kind: 'static',
        value: convertString({ value: result.value, timeZone }),
      };
    } else if (result.kind === 'row') {
      const { func } = result;
      result = {
        kind: 'row',
        func: (runState, row) =>
          convertString({ value: func(runState, row), timeZone }),
      };
    } else {
      const { func } = result;
      result = {
        kind: 'async',
        func: async (runState, row) =>
          convertString({ value: await func(runState, row), timeZone }),
      };
    }
  }
  const operands = state.operands;
  state.operands = outerOperands;
  if (operands.length === 0) {
    return result;
  }
  if (result.kind === 'static') {
    const { value } = result;
    return {
      kind: 'async',
      func: async (runState, row) => {
        await resolveOperands(operands, runState, row);
        return value;
      },
    };
  }
  const { func } = result;
  return {
    kind: 'async',
    func: async (runState, row) => {
      await resolveOperands(operands, runState, row);
      return func(runState, row);
    },
  };
}

export function getValue(
  expr: unknown,
  state: CompileState
): SyncGetValueResult {
  const result = getValueAsync(expr, state);
  if (result.kind !== 'async') {
    return result;
  }
  const slot: { value: MysqlValue } = { value: null };
  state.operands.push({ func: result.func, slot });
  return { kind: 'row', func: () => slot.value };
}

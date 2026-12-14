import { SQLError } from '@/error';
import type { SourceRow } from '@/lib/handler_types';
import { convertNum, convertString } from '@/lib/helpers/sql_conversion';
import { compareKeyValues } from '@/lib/helpers/stage_keys';
import { SQLJson } from '@/lib/types/sql_json';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprCollation } from '../collation';
import { getExprMysqlType } from '../mysql_type';

import { compileNode } from './func_json_common';
import { getValue } from './get_value';

import type { ExprArgument } from '../collation';
import type { AccumulatorFactory, EvaluationState, RowFunc } from '../evaluate';
import type { AggregateFunction, CompileState } from './types';
import type { AggrFunc } from 'node-sql-parser/build/mysql';

const UINT64_MASK = (1n << 64n) - 1n;

function rejectDistinctOrOrder(expr: AggrFunc): void {
  if (expr.args.distinct || expr.args.orderby) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
}

function statsAggregate(
  expr: AggrFunc,
  state: CompileState,
  sample: boolean,
  root: boolean
): AccumulatorFactory {
  rejectDistinctOrOrder(expr);
  getExprMysqlType(expr, state);
  const arg = getValue(expr.args.expr, state);
  const constant = arg.kind === 'static' ? convertNum(arg.value) : null;
  const readArg: (runState: EvaluationState, row: SourceRow) => number | null =
    arg.kind === 'static'
      ? () => constant
      : (runState, row) => convertNum(arg.func(runState, row));
  return () => {
    let count = 0;
    let mean = 0;
    let sumSquares = 0;
    return {
      add(runState, row) {
        const value = readArg(runState, row);
        if (value !== null) {
          count++;
          const delta = value - mean;
          mean += delta / count;
          sumSquares += delta * (value - mean);
        }
      },
      result() {
        const divisor = sample ? count - 1 : count;
        if (divisor <= 0) {
          return null;
        }
        const variance = sumSquares / divisor;
        return root ? Math.sqrt(variance) : variance;
      },
    };
  };
}

function roundHalfEven(value: number): number {
  const floor = Math.floor(value);
  if (value - floor !== 0.5) {
    return Math.round(value);
  }
  return floor % 2 === 0 ? floor : floor + 1;
}

export function createBitReader(
  expr: AggrFunc,
  state: CompileState
): (runState: EvaluationState, row: SourceRow) => bigint | null {
  const argType = getExprMysqlType(expr.args.expr, state).type;
  const arg = getValue(expr.args.expr, state);
  function toBits(value: MysqlValue): bigint | null {
    const num = convertNum(value);
    if (num === null) {
      return null;
    }
    const whole =
      argType === 'DECIMAL'
        ? Math.sign(num) * Math.round(Math.abs(num))
        : roundHalfEven(num);
    return BigInt.asUintN(64, BigInt(whole));
  }
  return arg.kind === 'static'
    ? () => toBits(arg.value)
    : (runState, row) => toBits(arg.func(runState, row));
}

function bitAggregate(
  expr: AggrFunc,
  state: CompileState,
  identity: bigint,
  combine: (total: bigint, bits: bigint) => bigint
): AccumulatorFactory {
  rejectDistinctOrOrder(expr);
  getExprMysqlType(expr, state);
  const readBits = createBitReader(expr, state);
  return () => {
    let total = identity;
    return {
      add(runState, row) {
        const bits = readBits(runState, row);
        if (bits !== null) {
          total = combine(total, bits);
        }
      },
      result() {
        return total;
      },
    };
  };
}

function jsonArrayAgg(expr: AggrFunc, state: CompileState): AccumulatorFactory {
  rejectDistinctOrOrder(expr);
  const converter = compileNode(
    getExprMysqlType(expr.args.expr, state),
    state.session.timeZone
  );
  const arg = getValue(expr.args.expr, state);
  const readValue: (runState: EvaluationState, row: SourceRow) => unknown =
    arg.kind === 'static'
      ? () => converter(arg.value)
      : (runState, row) => converter(arg.func(runState, row));
  return () => {
    const nodes: unknown[] = [];
    return {
      add(runState, row) {
        nodes.push(readValue(runState, row));
      },
      result() {
        return nodes.length === 0 ? null : new SQLJson(nodes);
      },
    };
  };
}

function jsonObjectAgg(
  expr: AggrFunc,
  state: CompileState
): AccumulatorFactory {
  rejectDistinctOrOrder(expr);
  const pair = expr.args.expr as { type?: string; value?: unknown[] };
  if (pair.type !== 'expr_list' || pair.value?.length !== 2) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const [keyExpr, valueExpr] = pair.value;
  const converter = compileNode(
    getExprMysqlType(valueExpr, state),
    state.session.timeZone
  );
  const key = getValue(keyExpr, state);
  const value = getValue(valueExpr, state);
  const readKey: (runState: EvaluationState, row: SourceRow) => MysqlValue =
    key.kind === 'static'
      ? () => key.value
      : (runState, row) => key.func(runState, row);
  const readValue: (runState: EvaluationState, row: SourceRow) => unknown =
    value.kind === 'static'
      ? () => converter(value.value)
      : (runState, row) => converter(value.func(runState, row));
  return () => {
    const entries = new Map<string, unknown>();
    return {
      add(runState, row) {
        const keyValue = readKey(runState, row);
        if (keyValue === null) {
          throw new SQLError({ err: 'ER_JSON_DOCUMENT_NULL_KEY' });
        }
        entries.set(String(keyValue), readValue(runState, row));
      },
      result() {
        return entries.size === 0
          ? null
          : new SQLJson(Object.fromEntries(entries));
      },
    };
  };
}

function groupConcat(expr: AggrFunc, state: CompileState): AccumulatorFactory {
  const { timeZone } = state.session;
  const argExpr: unknown = expr.args.expr;
  const valueExprs =
    typeof argExpr === 'object' &&
    argExpr !== null &&
    'type' in argExpr &&
    argExpr.type === 'expr_list' &&
    'value' in argExpr &&
    Array.isArray(argExpr.value)
      ? (argExpr.value as unknown[])
      : [argExpr];
  const parts = valueExprs.map((valueExpr) => {
    const info = getExprMysqlType(valueExpr, state);
    const decimals = info.type === 'DECIMAL' ? info.scale : undefined;
    const fn = getValue(valueExpr, state);
    const read: RowFunc = fn.kind === 'static' ? () => fn.value : fn.func;
    return { read, decimals };
  });
  function readValue(runState: EvaluationState, row: SourceRow): string | null {
    let text = '';
    for (const { read, decimals } of parts) {
      const part = convertString({
        value: read(runState, row),
        decimals,
        timeZone,
      });
      if (part === null) {
        return null;
      }
      text += part;
    }
    return text;
  }
  const orderItems = expr.args.orderby ?? [];
  const readOrder = orderItems.map((item) => {
    const fn = getValue(item.expr, state);
    return fn.kind === 'static'
      ? () => fn.value
      : (runState: EvaluationState, row: SourceRow) => fn.func(runState, row);
  });
  const descending = orderItems.map((item) => item.type === 'DESC');
  const separatorNode = expr.args.separator as
    { value: { value: unknown } } | undefined;
  const separator = separatorNode ? String(separatorNode.value.value) : ',';
  const maxBytes = state.session.groupConcatMaxLen;
  const collation = getExprCollation(valueExprs as ExprArgument[], state);
  const distinct = Boolean(expr.args.distinct);
  return () => {
    const items: { text: string; keys: unknown[] }[] = [];
    const seen = new Set<string>();
    return {
      add(runState, row) {
        const value = readValue(runState, row);
        if (value === null) {
          return;
        }
        const text = value;
        if (distinct) {
          if (seen.has(text)) {
            return;
          }
          seen.add(text);
        }
        const keys = readOrder.map((read) => read(runState, row));
        items.push({ text, keys });
      },
      result() {
        if (items.length === 0) {
          return null;
        }
        if (orderItems.length > 0) {
          items.sort((a, b) => {
            for (const [index, key] of a.keys.entries()) {
              const cmp = compareKeyValues(key, b.keys[index], collation);
              if (cmp !== 0) {
                return descending[index] ? -cmp : cmp;
              }
            }
            return 0;
          });
        }
        const joined = items.map((item) => item.text).join(separator);
        const bytes = Buffer.from(joined, 'utf8');
        if (bytes.length <= maxBytes) {
          return joined;
        }
        return bytes.subarray(0, maxBytes).toString('utf8');
      },
    };
  };
}

export const ExtraAggregateFunctions: Record<string, AggregateFunction> = {
  std: (expr, state) => statsAggregate(expr, state, false, true),
  stddev: (expr, state) => statsAggregate(expr, state, false, true),
  stddev_pop: (expr, state) => statsAggregate(expr, state, false, true),
  stddev_samp: (expr, state) => statsAggregate(expr, state, true, true),
  variance: (expr, state) => statsAggregate(expr, state, false, false),
  var_pop: (expr, state) => statsAggregate(expr, state, false, false),
  var_samp: (expr, state) => statsAggregate(expr, state, true, false),
  bit_and: (expr, state) =>
    bitAggregate(expr, state, UINT64_MASK, (total, bits) => total & bits),
  bit_or: (expr, state) =>
    bitAggregate(expr, state, 0n, (total, bits) => total | bits),
  bit_xor: (expr, state) =>
    bitAggregate(expr, state, 0n, (total, bits) => total ^ bits),
  json_arrayagg: jsonArrayAgg,
  json_objectagg: jsonObjectAgg,
  group_concat: groupConcat,
};

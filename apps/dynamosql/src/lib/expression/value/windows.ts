import { SQLError } from '@/error';
import type { SourceRow } from '@/lib/handler_types';
import { getFunctionName } from '@/lib/helpers/ast_helper';
import {
  convertBigInt,
  convertNum,
  roundDecimalText,
} from '@/lib/helpers/sql_conversion';

import { getExprCollation } from '../collation';
import { getExprMysqlType } from '../mysql_type';

import { getWindowSpecification, isWindowOver, resolveFrame } from './frame';
import { feedAccumulator, getValue, getValueAsync } from './get_value';
import { WindowAggregateFunctions } from './windows_aggr';
import { WindowRankFunctions } from './windows_rank';
import { WindowValueFunctions } from './windows_value';

import type { ExprArgument } from '../collation';
import type {
  EvaluationState,
  Frame,
  GetValueResult,
  WindowAccumulatorFactory,
} from '../evaluate';
import type { CompileState, WindowFunction, WindowOver } from './types';
import type {
  AggrFunc,
  Function as FunctionExpr,
} from 'node-sql-parser/build/mysql';

function sum(
  expr: AggrFunc | FunctionExpr,
  state: CompileState
): { frame: Frame; create: WindowAccumulatorFactory } {
  if (expr.type !== 'aggr_func' || expr.args.distinct || expr.args.orderby) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const info = getExprMysqlType(expr, state);
  const frame = resolveFrame(expr);
  if (!frame) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const sliding = frame.start !== 'unbounded';
  const arg = getValue(expr.args.expr, state);
  if (getExprMysqlType(expr.args.expr, state).type === 'BIGINT') {
    const constantInt = arg.kind === 'static' ? convertBigInt(arg.value) : null;
    const readInt: (
      runState: EvaluationState,
      row: SourceRow
    ) => bigint | null =
      arg.kind === 'static'
        ? () => constantInt
        : (runState, row) => convertBigInt(arg.func(runState, row));
    return {
      frame,
      create: () => {
        let total = 0n;
        let count = 0;
        const entered: (bigint | null)[] = [];
        let oldest = 0;
        return {
          add(runState, row) {
            const value = readInt(runState, row);
            if (sliding) {
              entered.push(value);
            }
            if (value !== null) {
              total += value;
              count++;
            }
          },
          remove() {
            const value = entered[oldest++];
            if (value !== null && value !== undefined) {
              total -= value;
              count--;
            }
            if (oldest * 2 > entered.length) {
              entered.splice(0, oldest);
              oldest = 0;
            }
          },
          result() {
            return count === 0 ? null : Number(total);
          },
        };
      },
    };
  }
  const scale = info.type === 'DECIMAL' ? info.scale : undefined;
  const constant = arg.kind === 'static' ? convertNum(arg.value) : null;
  const readArg: (runState: EvaluationState, row: SourceRow) => number | null =
    arg.kind === 'static'
      ? () => constant
      : (runState, row) => convertNum(arg.func(runState, row));
  return {
    frame,
    create: () => {
      let total = 0;
      let count = 0;
      const entered: (number | null)[] = [];
      let oldest = 0;
      return {
        add(runState, row) {
          const value = readArg(runState, row);
          if (sliding) {
            entered.push(value);
          }
          if (value !== null) {
            total += value;
            count++;
          }
        },
        remove() {
          const value = entered[oldest++];
          if (value !== null && value !== undefined) {
            total -= value;
            count--;
          }
          if (oldest * 2 > entered.length) {
            entered.splice(0, oldest);
            oldest = 0;
          }
        },
        result() {
          if (count === 0) {
            return null;
          }
          return scale === undefined ? total : roundDecimalText(total, scale);
        },
      };
    },
  };
}

const WindowFunctions: Record<string, WindowFunction> = {
  sum,
  ...WindowAggregateFunctions,
  ...WindowRankFunctions,
  ...WindowValueFunctions,
};

export function compileWindow(
  node: AggrFunc | FunctionExpr,
  state: CompileState
): GetValueResult {
  const name =
    node.type === 'aggr_func' ? node.name : getFunctionName(node.name);
  const { windows } = state;
  if (!windows || state.scope !== null) {
    throw new SQLError({
      err: 'ER_WINDOW_INVALID_WINDOW_FUNC_USE',
      args: [name.toUpperCase()],
    });
  }
  const over = node.over;
  const compile = WindowFunctions[name.toLowerCase()];
  if (!isWindowOver(over) || !compile) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  let resolved: WindowOver = over;
  let expr: AggrFunc | FunctionExpr = node;
  if (typeof over.as_window_specification === 'string') {
    const named = state.namedWindows?.get(
      over.as_window_specification.toLowerCase()
    );
    if (!named || !isWindowOver(named)) {
      throw new SQLError({
        err: 'ER_WINDOW_NO_SUCH_WINDOW',
        args: [over.as_window_specification],
      });
    }
    resolved = named;
    expr = { ...node, over: named };
  }
  const spec = getWindowSpecification(resolved);
  const inner: CompileState = { ...state, operands: [], scope: 'window' };
  const partitionKeys = (spec.partitionby ?? []).map((part) => ({
    result: getValueAsync(part.expr, inner),
    collation: getExprCollation(part.expr as ExprArgument, state),
    descending: false,
  }));
  const orderKeys = (spec.orderby ?? []).map((order) => ({
    result: getValueAsync(order.expr, inner),
    collation: getExprCollation(order.expr as ExprArgument, state),
    descending: order.type === 'DESC',
  }));
  const { frame, create } = compile(expr, inner);
  const slot = windows.length;
  windows.push({
    node: expr,
    slot,
    passKey: JSON.stringify([spec.partitionby, spec.orderby]),
    partitionKeys,
    orderKeys,
    frame,
    create,
    add: feedAccumulator(inner.operands),
  });
  return {
    kind: 'row',
    func: (_state, row) => row.windowValues?.[slot] ?? null,
  };
}

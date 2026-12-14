import { SQLError } from '@/error';
import type { SourceRow } from '@/lib/handler_types';
import {
  convertBigInt,
  convertNum,
  numericConverter,
  roundDecimalText,
} from '@/lib/helpers/sql_conversion';

import { isStrictWrite } from '../evaluate';
import { getExprMysqlType } from '../mysql_type';

import { BasicAggregateFunctions, createDistinctKey } from './aggregates_basic';
import { ExtraAggregateFunctions } from './aggregates_extra';
import { numericOperandValue } from './leaf_values';

import type { AccumulatorFactory, EvaluationState } from '../evaluate';
import type { AggregateFunction, CompileState } from './types';
import type { AggrFunc } from 'node-sql-parser/build/mysql';

function sum(expr: AggrFunc, state: CompileState): AccumulatorFactory {
  if (expr.args.orderby) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const info = getExprMysqlType(expr, state);
  const arg = numericOperandValue(expr.args.expr, state, 'DOUBLE');
  if (expr.args.distinct) {
    const keyOf = createDistinctKey([expr.args.expr], state);
    const readNum: (
      runState: EvaluationState,
      row: SourceRow
    ) => number | null =
      arg.kind === 'static'
        ? () => convertNum(arg.value)
        : (runState, row) => convertNum(arg.func(runState, row));
    const scale = info.type === 'DECIMAL' ? info.scale : undefined;
    return () => {
      const seen = new Map<string, number>();
      return {
        add(runState, row) {
          const key = keyOf(runState, row);
          const value = readNum(runState, row);
          if (key !== null && value !== null) {
            seen.set(key, value);
          }
        },
        result() {
          if (seen.size === 0) {
            return null;
          }
          let total = 0;
          for (const value of seen.values()) {
            total += value;
          }
          return scale === undefined ? total : roundDecimalText(total, scale);
        },
      };
    };
  }
  if (getExprMysqlType(expr.args.expr, state).type === 'BIGINT') {
    const constantInt = arg.kind === 'static' ? convertBigInt(arg.value) : null;
    const readInt: (
      runState: EvaluationState,
      row: SourceRow
    ) => bigint | null =
      arg.kind === 'static'
        ? () => constantInt
        : (runState, row) => convertBigInt(arg.func(runState, row));
    return () => {
      let total = 0n;
      let count = 0;
      return {
        add(runState, row) {
          const value = readInt(runState, row);
          if (value !== null) {
            total += value;
            count++;
          }
        },
        result() {
          return count === 0 ? null : Number(total);
        },
      };
    };
  }
  const scale = info.type === 'DECIMAL' ? info.scale : undefined;
  const convertArg = numericConverter(isStrictWrite(state), 'DOUBLE');
  const constant = arg.kind === 'static' ? convertArg(arg.value) : null;
  const readArg: (runState: EvaluationState, row: SourceRow) => number | null =
    arg.kind === 'static'
      ? () => constant
      : (runState, row) => convertArg(arg.func(runState, row));
  return () => {
    let total = 0;
    let count = 0;
    return {
      add(runState, row) {
        const value = readArg(runState, row);
        if (value !== null) {
          total += value;
          count++;
        }
      },
      result() {
        if (count === 0) {
          return null;
        }
        return scale === undefined ? total : roundDecimalText(total, scale);
      },
    };
  };
}

export const AggregateFunctions: Record<string, AggregateFunction> = {
  ...ExtraAggregateFunctions,
  ...BasicAggregateFunctions,
  sum,
};

import { SQLError } from '@/error';
import type { SourceRow } from '@/lib/handler_types';
import {
  convertBigInt,
  convertNum,
  numericConverter,
} from '@/lib/helpers/sql_conversion';
import { SQLDecimal } from '@/lib/types/sql_decimal';

import { isStrictWrite } from '../evaluate';
import { getExprMysqlType } from '../mysql_type';

import { BasicAggregateFunctions, createDistinctKey } from './aggregates_basic';
import { ExtraAggregateFunctions } from './aggregates_extra';
import { createDecimalTotal, decimalUnits } from './decimal_arith';
import { numericOperandValue } from './leaf_values';

import type {
  AccumulatorFactory,
  EvaluationState,
  RowFunc,
} from '../evaluate';
import type { AggregateFunction, CompileState } from './types';
import type { AggrFunc } from 'node-sql-parser/build/mysql';

function sum(expr: AggrFunc, state: CompileState): AccumulatorFactory {
  if (expr.args.orderby) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const info = getExprMysqlType(expr, state);
  const argInfo = getExprMysqlType(expr.args.expr, state);
  const exact = info.type === 'DECIMAL';
  const arg = numericOperandValue(expr.args.expr, state, 'DOUBLE');
  const readRaw: RowFunc = arg.kind === 'static' ? () => arg.value : arg.func;
  if (expr.args.distinct) {
    const keyOf = createDistinctKey([expr.args.expr], state);
    if (exact) {
      return () => {
        const seen = new Map<string, number | bigint>();
        return {
          add(runState, row) {
            const key = keyOf(runState, row);
            const units = decimalUnits(readRaw(runState, row), argInfo);
            if (key !== null && units !== null) {
              seen.set(key, units);
            }
          },
          result() {
            if (seen.size === 0) {
              return null;
            }
            const total = createDecimalTotal(argInfo);
            for (const units of seen.values()) {
              total.add(units);
            }
            return new SQLDecimal(total.result(), info.scale ?? 0);
          },
        };
      };
    }
    const readNum: (
      runState: EvaluationState,
      row: SourceRow
    ) => number | null =
      arg.kind === 'static'
        ? () => convertNum(arg.value)
        : (runState, row) => convertNum(arg.func(runState, row));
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
          return total;
        },
      };
    };
  }
  if (argInfo.type === 'BIGINT') {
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
          return count === 0 ? null : new SQLDecimal(total, 0);
        },
      };
    };
  }
  if (exact) {
    return () => {
      const total = createDecimalTotal(argInfo);
      let count = 0;
      return {
        add(runState, row) {
          const units = decimalUnits(readRaw(runState, row), argInfo);
          if (units !== null) {
            total.add(units);
            count++;
          }
        },
        result() {
          return count === 0
            ? null
            : new SQLDecimal(total.result(), info.scale ?? 0);
        },
      };
    };
  }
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
        return count === 0 ? null : total;
      },
    };
  };
}

export const AggregateFunctions: Record<string, AggregateFunction> = {
  ...ExtraAggregateFunctions,
  ...BasicAggregateFunctions,
  sum,
};

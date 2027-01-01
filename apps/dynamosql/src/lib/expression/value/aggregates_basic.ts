import { FAMILY_BY_MYSQL_TYPE, INTEGER_FAMILIES } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import type { SourceRow } from '@/lib/handler_types';
import { foldString, stringCompare } from '@/lib/helpers/collation';
import { jsonCompare } from '@/lib/helpers/json_compare';
import {
  convertBigInt,
  convertDateTimeOrDate,
  convertNum,
  convertString,
  convertTime,
} from '@/lib/helpers/sql_conversion';
import type { SQLDate } from '@/lib/types/sql_date';
import type { SQLDateTime } from '@/lib/types/sql_datetime';
import type { SQLDecimal } from '@/lib/types/sql_decimal';
import type { SQLJson } from '@/lib/types/sql_json';
import type { SQLTime } from '@/lib/types/sql_time';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprCollation } from '../collation/collation_expression';
import { getExprMysqlType } from '../mysql_type';

import {
  alignTo,
  createDecimalTotal,
  decimalMean,
  decimalUnits,
  isWideDecimal,
  toExact,
} from './decimal_arith';
import { getValue } from './get_value';

import type { AccumulatorFactory, EvaluationState, RowFunc } from '../evaluate';
import type { AggregateFunction, CompileState } from './types';
import type { AggrFunc, ExpressionValue } from 'node-sql-parser/build/mysql';

type Family = (typeof FAMILY_BY_MYSQL_TYPE)[string];

const MINMAX_FAMILY_BY_TYPE: Record<string, Family> = {
  ...FAMILY_BY_MYSQL_TYPE,
  FLOAT: 'double',
  ENUM: 'varchar',
  SET: 'varchar',
};

export function createDistinctKey(
  args: unknown[],
  state: CompileState
): (runState: EvaluationState, row: SourceRow) => string | null {
  const parts = args.map((arg) => {
    const operand = getValue(arg, state);
    const read: RowFunc =
      operand.kind === 'static' ? () => operand.value : operand.func;
    const info = getExprMysqlType(arg, state);
    const family = FAMILY_BY_MYSQL_TYPE[info.type];
    let toKey: (value: MysqlValue) => string | null;
    if (family && INTEGER_FAMILIES.has(family)) {
      toKey = (value) => {
        const num = convertBigInt(value);
        return num === null ? null : String(num);
      };
    } else if (isWideDecimal(info)) {
      toKey = (value) => {
        const exact = toExact(value, info);
        return exact === null ? null : String(alignTo(exact, info.scale ?? 0));
      };
    } else if (family === 'decimal' || family === 'double') {
      toKey = (value) => {
        const num = convertNum(value);
        return num === null ? null : String(num);
      };
    } else {
      const collation = getExprCollation(arg as ExpressionValue, state);
      const { timeZone } = state.session;
      toKey = (value) => {
        const text = convertString({ value, timeZone });
        return text === null ? null : foldString(text, collation);
      };
    }
    return { read, toKey };
  });
  return (runState, row) => {
    const keys: string[] = [];
    for (const { read, toKey } of parts) {
      const key = toKey(read(runState, row));
      if (key === null) {
        return null;
      }
      keys.push(key);
    }
    return JSON.stringify(keys);
  };
}

function count(expr: AggrFunc, state: CompileState): AccumulatorFactory {
  if ((expr.args.expr as { type?: string }).type === 'star') {
    return () => {
      let total = 0;
      return {
        add() {
          total++;
        },
        result() {
          return total;
        },
      };
    };
  }
  if (expr.args.distinct) {
    const listed = expr.args.expr;
    const args =
      'type' in listed && listed.type === 'expr_list' && listed.value
        ? (listed.value as ExpressionValue[])
        : [listed as ExpressionValue];
    const keyOf = createDistinctKey(args, state);
    return () => {
      const seen = new Set<string>();
      return {
        add(runState, row) {
          const key = keyOf(runState, row);
          if (key !== null) {
            seen.add(key);
          }
        },
        result() {
          return seen.size;
        },
      };
    };
  }
  const operand = getValue(expr.args.expr, state);
  const read: RowFunc =
    operand.kind === 'static' ? () => operand.value : operand.func;
  return () => {
    let total = 0;
    return {
      add(runState, row) {
        const value = read(runState, row);
        if (value !== null) {
          total++;
        }
      },
      result() {
        return total;
      },
    };
  };
}

function avg(expr: AggrFunc, state: CompileState): AccumulatorFactory {
  const info = getExprMysqlType(expr, state);
  const operand = getValue(expr.args.expr, state);
  if (info.type === 'DECIMAL') {
    const argInfo = getExprMysqlType(expr.args.expr, state);
    const readRaw: RowFunc =
      operand.kind === 'static' ? () => operand.value : operand.func;
    if (expr.args.distinct) {
      const keyOf = createDistinctKey([expr.args.expr], state);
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
            return decimalMean(total.result(), seen.size, argInfo, info);
          },
        };
      };
    }
    return () => {
      const total = createDecimalTotal(argInfo);
      let nonNull = 0;
      return {
        add(runState, row) {
          const units = decimalUnits(readRaw(runState, row), argInfo);
          if (units !== null) {
            total.add(units);
            nonNull++;
          }
        },
        result() {
          return nonNull === 0
            ? null
            : decimalMean(total.result(), nonNull, argInfo, info);
        },
      };
    };
  }
  const constant = operand.kind === 'static' ? convertNum(operand.value) : null;
  const readNum: (runState: EvaluationState, row: SourceRow) => number | null =
    operand.kind === 'static'
      ? () => constant
      : (runState, row) => convertNum(operand.func(runState, row));
  if (expr.args.distinct) {
    const keyOf = createDistinctKey([expr.args.expr], state);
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
          return total / seen.size;
        },
      };
    };
  }
  return () => {
    let total = 0;
    let cnt = 0;
    return {
      add(runState, row) {
        const value = readNum(runState, row);
        if (value !== null) {
          total += value;
          cnt++;
        }
      },
      result() {
        return cnt === 0 ? null : total / cnt;
      },
    };
  };
}

export function minMaxComparison(
  expr: AggrFunc,
  state: CompileState,
  pickGreater: boolean
): {
  convert: (value: MysqlValue) => MysqlValue;
  better: (candidate: MysqlValue, best: MysqlValue) => boolean;
} {
  const info = getExprMysqlType(expr, state);
  const family = MINMAX_FAMILY_BY_TYPE[info.type];
  const { timeZone } = state.session;
  let convert: (value: MysqlValue) => MysqlValue;
  let better: (candidate: MysqlValue, best: MysqlValue) => boolean;
  if (family === 'char' || family === 'varchar' || family === 'text') {
    const collation = getExprCollation(expr.args.expr, state);
    convert = (value) => convertString({ value, timeZone });
    better = (candidate, best) => {
      const cmp = stringCompare(candidate as string, best as string, collation);
      return pickGreater ? cmp > 0 : cmp < 0;
    };
  } else if (family === 'binary') {
    convert = (value) => (value === null ? null : Buffer.from(value as string));
    better = (candidate, best) => {
      const cmp = Buffer.compare(candidate as Buffer, best as Buffer);
      return pickGreater ? cmp > 0 : cmp < 0;
    };
  } else if (family === 'json') {
    convert = (value) => value;
    better = (candidate, best) => {
      const cmp = jsonCompare(
        (candidate as SQLJson).node,
        (best as SQLJson).node
      );
      return pickGreater ? cmp > 0 : cmp < 0;
    };
  } else if (family === 'date' || family === 'datetime') {
    convert = (value) => convertDateTimeOrDate({ value, timeZone });
    better = (candidate, best) => {
      const a = candidate as SQLDate | SQLDateTime;
      const b = best as SQLDate | SQLDateTime;
      const cmp = a.getTime() + a.getFraction() - b.getTime() - b.getFraction();
      return pickGreater ? cmp > 0 : cmp < 0;
    };
  } else if (family === 'time') {
    convert = (value) => convertTime({ value, timeZone });
    better = (candidate, best) => {
      const a = candidate as SQLTime;
      const b = best as SQLTime;
      const cmp = a.getTime() - b.getTime();
      return pickGreater ? cmp > 0 : cmp < 0;
    };
  } else if (info.type === 'BIGINT' || info.type === 'BIT') {
    convert = (value) => convertBigInt(value);
    better = (candidate, best) =>
      pickGreater
        ? (candidate as bigint) > (best as bigint)
        : (candidate as bigint) < (best as bigint);
  } else if (isWideDecimal(info)) {
    const scale = info.scale ?? 0;
    convert = (value) => toExact(value, info);
    better = (candidate, best) => {
      const a = alignTo(candidate as SQLDecimal, scale);
      const b = alignTo(best as SQLDecimal, scale);
      return pickGreater ? a > b : a < b;
    };
  } else if (
    (family && INTEGER_FAMILIES.has(family)) ||
    family === 'decimal' ||
    family === 'double'
  ) {
    convert = (value) => convertNum(value);
    better = (candidate, best) =>
      pickGreater
        ? (candidate as number) > (best as number)
        : (candidate as number) < (best as number);
  } else if (info.type === 'NULL') {
    convert = () => null;
    better = () => false;
  } else {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  return { convert, better };
}

function minMax(
  expr: AggrFunc,
  state: CompileState,
  pickGreater: boolean
): AccumulatorFactory {
  const { convert, better } = minMaxComparison(expr, state, pickGreater);
  const operand = getValue(expr.args.expr, state);
  const read: RowFunc =
    operand.kind === 'static' ? () => operand.value : operand.func;
  return () => {
    let best: MysqlValue = null;
    return {
      add(runState, row) {
        const value = convert(read(runState, row));
        if (value !== null && (best === null || better(value, best))) {
          best = value;
        }
      },
      result() {
        return best;
      },
    };
  };
}

export const BasicAggregateFunctions: Record<string, AggregateFunction> = {
  count,
  avg,
  min: (expr, state) => minMax(expr, state, false),
  max: (expr, state) => minMax(expr, state, true),
};

import { FAMILY_BY_MYSQL_TYPE, INTEGER_FAMILIES } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import {
  convertBigInt,
  convertNum,
  roundDecimalText,
} from '@/lib/helpers/sql_conversion';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprMysqlType } from '../mysql_type';

import {
  isWideDecimal,
  roundToPlaces,
  toExact,
} from './decimal_arith';
import { getValue } from './get_value';

import type { GetValueResult, RowFunc } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

function compileArgs(
  expr: FunctionExpr,
  state: CompileState,
  min: number,
  max: number,
  compute: (values: MysqlValue[]) => MysqlValue
): GetValueResult {
  assertArgCount(expr, min, max);
  const args = expr.args.value.map((arg) => getValue(arg, state));
  const staticValues = args.flatMap((arg) =>
    arg.kind === 'static' ? [arg.value] : []
  );
  if (staticValues.length === args.length) {
    try {
      return { kind: 'static', value: compute(staticValues) };
    } catch (err) {
      if (!(err instanceof SQLError)) {
        throw err;
      }
      return {
        kind: 'row',
        func: () => {
          throw err;
        },
      };
    }
  }
  const readers: RowFunc[] = args.map((arg) =>
    arg.kind === 'static' ? () => arg.value : arg.func
  );
  return {
    kind: 'row',
    func: (runState, row) =>
      compute(readers.map((read) => read(runState, row))),
  };
}

function unaryDouble(
  expr: FunctionExpr,
  state: CompileState,
  compute: (num: number) => number | null
): GetValueResult {
  return compileArgs(expr, state, 1, 1, ([value]) => {
    const num = convertNum(value);
    return num === null ? null : compute(num);
  });
}

function unsignedBaseString(
  expr: FunctionExpr,
  state: CompileState,
  radix: number
): GetValueResult {
  return compileArgs(expr, state, 1, 1, ([value]) => {
    const num = convertNum(value);
    if (num === null) {
      return null;
    }
    const big = BigInt(Math.trunc(num));
    return (big < 0n ? (1n << 64n) + big : big).toString(radix);
  });
}

export const MathAdvancedFunctions: Record<string, FunctionHandler> = {
  ln: (expr, state) =>
    unaryDouble(expr, state, (num) => (num > 0 ? Math.log(num) : null)),
  log: (expr, state) =>
    compileArgs(expr, state, 1, 2, ([first, second]) => {
      const base = convertNum(first);
      if (second === undefined) {
        return base !== null && base > 0 ? Math.log(base) : null;
      }
      const num = convertNum(second);
      const invalid =
        base === null || num === null || base <= 0 || base === 1 || num <= 0;
      if (invalid) {
        return null;
      }
      return Math.log(num) / Math.log(base);
    }),
  log2: (expr, state) =>
    unaryDouble(expr, state, (num) => (num > 0 ? Math.log2(num) : null)),
  log10: (expr, state) =>
    unaryDouble(expr, state, (num) => (num > 0 ? Math.log10(num) : null)),
  acos: (expr, state) =>
    unaryDouble(expr, state, (num) =>
      num >= -1 && num <= 1 ? Math.acos(num) : null
    ),
  asin: (expr, state) =>
    unaryDouble(expr, state, (num) =>
      num >= -1 && num <= 1 ? Math.asin(num) : null
    ),
  atan: (expr, state) => unaryDouble(expr, state, Math.atan),
  atan2: (expr, state) =>
    compileArgs(expr, state, 2, 2, ([y, x]) => {
      const num1 = convertNum(y);
      const num2 = convertNum(x);
      return num1 === null || num2 === null ? null : Math.atan2(num1, num2);
    }),
  cos: (expr, state) => unaryDouble(expr, state, Math.cos),
  sin: (expr, state) => unaryDouble(expr, state, Math.sin),
  tan: (expr, state) => unaryDouble(expr, state, Math.tan),
  cot: (expr, state) =>
    unaryDouble(expr, state, (num) => {
      const cot = 1 / Math.tan(num);
      if (!Number.isFinite(cot)) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return cot;
    }),
  bin: (expr, state) => unsignedBaseString(expr, state, 2),
  oct: (expr, state) => unsignedBaseString(expr, state, 8),
  bit_count: (expr, state) => {
    assertArgCount(expr, 1);
    const operand = getExprMysqlType(expr.args.value[0], state);
    const family = FAMILY_BY_MYSQL_TYPE[operand.type];
    const toBig =
      family !== undefined && INTEGER_FAMILIES.has(family)
        ? convertBigInt
        : (value: MysqlValue | undefined): bigint | null => {
            const num = convertNum(value);
            return num === null
              ? null
              : BigInt(Math.sign(num) * Math.round(Math.abs(num)));
          };
    return compileArgs(expr, state, 1, 1, ([value]) => {
      const big = toBig(value);
      return big === null
        ? null
        : BigInt.asUintN(64, big).toString(2).replaceAll('0', '').length;
    });
  },
  truncate: (expr, state) => {
    assertArgCount(expr, 2);
    const info = getExprMysqlType(expr, state);
    if (info.type === 'BIGINT') {
      return compileArgs(expr, state, 2, 2, ([value, places]) => {
        const big = convertBigInt(value);
        const decimals = convertBigInt(places);
        if (big === null || decimals === null) {
          return null;
        }
        if (decimals >= 0n) {
          return big;
        }
        const divisor = 10n ** (decimals <= -20n ? 20n : -decimals);
        return (big / divisor) * divisor;
      });
    }
    const scale = info.type === 'DECIMAL' ? info.scale : undefined;
    const argInfo = getExprMysqlType(expr.args.value[0], state);
    if (isWideDecimal(argInfo)) {
      return compileArgs(expr, state, 2, 2, ([value, places]) => {
        const exact = toExact(value ?? null, argInfo);
        const decimals = convertNum(places);
        if (exact === null || decimals === null) {
          return null;
        }
        const truncated = roundToPlaces(exact, Math.round(decimals), false);
        return isWideDecimal(info) ? truncated : truncated.toNumber();
      });
    }
    return compileArgs(expr, state, 2, 2, ([value, places]) => {
      const num = convertNum(value);
      const decimals = convertNum(places);
      if (num === null || decimals === null) {
        return null;
      }
      const multiplier = 10 ** Math.round(decimals);
      const truncated = Math.trunc(num * multiplier) / multiplier;
      if (!Number.isFinite(truncated)) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return scale === undefined
        ? truncated
        : roundDecimalText(truncated, scale);
    });
  },
};

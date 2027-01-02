import { FAMILY_BY_MYSQL_TYPE, MAX_DECIMAL_SCALE } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import { MAX_NARROW_PRECISION } from '@/lib/helpers/exact_decimal';
import {
  convertBigInt,
  convertDateTimeOrDate,
  convertNum,
  convertString,
  numericConverter,
  roundDecimalText,
} from '@/lib/helpers/sql_conversion';
import type { SQLDate } from '@/lib/types/sql_date';
import type { SQLDateTime } from '@/lib/types/sql_datetime';
import { SQLDecimal } from '@/lib/types/sql_decimal';
import { createSQLInterval } from '@/lib/types/sql_interval';
import type { SQLInterval } from '@/lib/types/sql_interval';
import type { SQLTime } from '@/lib/types/sql_time';
import type { MysqlValue } from '@/lib/types/value_type';

import { isStrictWrite } from '../evaluate';
import { getExprMysqlType } from '../mysql_type';

import {
  alignTo,
  divisionByZero,
  exactOperation,
  exactRemainder,
  isWideDecimal,
  pairOperation,
  roundToPlaces,
  usesExactArithmetic,
  usesExactRemainder,
} from './decimal_arith';
import {
  andOperator,
  inOperator,
  notInOperator,
  orOperator,
} from './func_compare';
import {
  betweenOperator,
  equalsOperator,
  greaterEqualOperator,
  greaterOperator,
  lessEqualOperator,
  lessOperator,
  likeOperator,
  nullSafeEqualsOperator,
  notBetweenOperator,
  notEqualsOperator,
  notLikeOperator,
  xorOperator,
} from './func_comparison';
import { isNotOperator, isOperator } from './func_is';
import {
  jsonExtractOperator,
  jsonUnquoteExtractOperator,
  memberOfOperator,
} from './func_json_query';
import { soundsLikeOperator } from './func_string_encoding';
import { notRegexpOperator, regexpOperator } from './func_string_regexp';
import { bitIntegerConverter, numericOperandValue } from './leaf_values';

import type { ExprArgument } from '../collation';
import type { GetValueResult } from '../evaluate';
import type { CompileState, OperatorHandler } from './types';
import type { Binary } from 'node-sql-parser/build/mysql';

const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;
const UINT64_MAX = 2n ** 64n - 1n;
const INT_FAMILY_DIGITS = 10;

type Num = bigint | number;

function unitDigits(
  operand: ExprArgument,
  state: CompileState,
  unitScale: number
): number | undefined {
  const info = getExprMysqlType(operand, state);
  const family = FAMILY_BY_MYSQL_TYPE[info.type];
  if (family === 'int') {
    return INT_FAMILY_DIGITS + unitScale;
  }
  if (family === 'decimal' && info.precision !== undefined) {
    return info.precision - (info.scale ?? 0) + unitScale;
  }
  return undefined;
}

function scaledUnits(value: MysqlValue, scale: number): number | null {
  const num = convertNum(value);
  return num === null ? null : Math.round(num * 10 ** scale);
}

function narrowAligned(
  expr: Binary,
  state: CompileState,
  combine: (x: number, y: number) => number | null
): GetValueResult | null {
  const info = getExprMysqlType(expr, state);
  if (info.type !== 'DECIMAL' || isWideDecimal(info)) {
    return null;
  }
  const scale = info.scale ?? 0;
  const left = unitDigits(expr.left, state, scale);
  const right = unitDigits(expr.right, state, scale);
  if (
    left === undefined ||
    right === undefined ||
    left > MAX_NARROW_PRECISION ||
    right > MAX_NARROW_PRECISION
  ) {
    return null;
  }
  return pairOperation(expr.left, expr.right, state, (a, b) => {
    const x = scaledUnits(a, scale);
    const y = scaledUnits(b, scale);
    const units = x === null || y === null ? null : combine(x, y);
    return units === null ? null : (units / 10 ** scale) || 0;
  });
}

function plus(expr: Binary, state: CompileState): GetValueResult {
  if (usesExactArithmetic(expr, state)) {
    return exactOperation(expr.left, expr.right, state, (a, b) => {
      const scale = Math.max(a.scale, b.scale);
      return new SQLDecimal(alignTo(a, scale) + alignTo(b, scale), scale);
    });
  }
  const narrow = narrowAligned(expr, state, (x, y) => x + y);
  if (narrow) {
    return narrow;
  }
  const info = getExprMysqlType(expr, state);
  const convertNumber = numericConverter(isStrictWrite(state), 'DOUBLE');
  const leftInterval =
    'type' in expr.left && expr.left.type === 'interval' ? expr.left : null;
  const rightInterval =
    'type' in expr.right && expr.right.type === 'interval' ? expr.right : null;
  let convertLeft: (value: MysqlValue) => MysqlValue;
  let convertRight: (value: MysqlValue) => MysqlValue;
  let add: (a: MysqlValue, b: MysqlValue) => MysqlValue;
  if (leftInterval ?? rightInterval) {
    const { timeZone } = state.session;
    const baseExpr = rightInterval ? expr.left : expr.right;
    const baseType = getExprMysqlType(baseExpr, state).type;
    const unit = (rightInterval ?? leftInterval)?.unit ?? '';
    const toBase: (value: MysqlValue) => MysqlValue = [
      'DATE',
      'DATETIME',
      'TIMESTAMP',
      'TIME',
    ].includes(baseType)
      ? (value) => value
      : (value) =>
          value === null ? null : convertDateTimeOrDate({ value, timeZone });
    function toInterval(value: MysqlValue): MysqlValue {
      return value === null ? null : createSQLInterval(value, unit);
    }
    convertLeft = leftInterval ? toInterval : toBase;
    convertRight = rightInterval ? toInterval : toBase;
    add = rightInterval
      ? (a, b) =>
          (b as SQLInterval).add(a as SQLDateTime | SQLDate | SQLTime, timeZone)
      : (a, b) =>
          (a as SQLInterval).add(
            b as SQLDateTime | SQLDate | SQLTime,
            timeZone
          );
    if (info.type === 'CHAR' || info.type === 'VARCHAR') {
      const addTemporal = add;
      add = (a, b) => convertString({ value: addTemporal(a, b), timeZone });
    }
  } else if (info.type === 'BIGINT' || info.unsigned === true) {
    const min = info.unsigned ? 0n : INT64_MIN;
    const max = info.unsigned ? UINT64_MAX : INT64_MAX;
    convertLeft = convertBigInt;
    convertRight = convertBigInt;
    add = (a, b) => {
      const sum = (a as bigint) + (b as bigint);
      if (sum < min || sum > max) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return sum;
    };
  } else {
    const scale = info.type === 'DECIMAL' ? info.scale : undefined;
    convertLeft = convertNumber;
    convertRight = convertNumber;
    add = (a, b) => {
      const sum = (a as number) + (b as number);
      if (!Number.isFinite(sum)) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return scale === undefined ? sum : roundDecimalText(sum, scale);
    };
  }

  const left = numericOperandValue(
    leftInterval ? leftInterval.expr : expr.left,
    state,
    leftInterval ? undefined : 'DOUBLE'
  );
  const right = numericOperandValue(
    rightInterval ? rightInterval.expr : expr.right,
    state,
    rightInterval ? undefined : 'DOUBLE'
  );
  if (left.kind === 'static') {
    const a = convertLeft(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convertRight(right.value);
      if (b === null) {
        return { kind: 'static', value: null };
      }
      try {
        return { kind: 'static', value: add(a, b) };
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
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convertRight(right.func(runState, row));
        return b === null ? null : add(a, b);
      },
    };
  }
  if (right.kind === 'static') {
    const b = convertRight(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convertLeft(left.func(runState, row));
        return a === null ? null : add(a, b);
      },
    };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convertLeft(left.func(runState, row));
      const b = convertRight(right.func(runState, row));
      return a === null || b === null ? null : add(a, b);
    },
  };
}

function minus(expr: Binary, state: CompileState): GetValueResult {
  if (usesExactArithmetic(expr, state)) {
    return exactOperation(expr.left, expr.right, state, (a, b) => {
      const scale = Math.max(a.scale, b.scale);
      return new SQLDecimal(alignTo(a, scale) - alignTo(b, scale), scale);
    });
  }
  const narrow = narrowAligned(expr, state, (x, y) => x - y);
  if (narrow) {
    return narrow;
  }
  const info = getExprMysqlType(expr, state);
  const convertNumber = numericConverter(isStrictWrite(state), 'DOUBLE');
  const rightInterval =
    'type' in expr.right && expr.right.type === 'interval' ? expr.right : null;
  let convertLeft: (value: MysqlValue) => MysqlValue;
  let convertRight: (value: MysqlValue) => MysqlValue;
  let subtract: (a: MysqlValue, b: MysqlValue) => MysqlValue;
  if (rightInterval) {
    const { timeZone } = state.session;
    const { unit } = rightInterval;
    const baseType = getExprMysqlType(expr.left, state).type;
    convertLeft = ['DATE', 'DATETIME', 'TIMESTAMP', 'TIME'].includes(baseType)
      ? (value) => value
      : (value) =>
          value === null ? null : convertDateTimeOrDate({ value, timeZone });
    convertRight = (value) =>
      value === null ? null : createSQLInterval(value, unit);
    subtract = (a, b) =>
      (b as SQLInterval).add(
        a as SQLDateTime | SQLDate | SQLTime,
        timeZone,
        -1
      );
    if (info.type === 'CHAR' || info.type === 'VARCHAR') {
      const subtractTemporal = subtract;
      subtract = (a, b) =>
        convertString({ value: subtractTemporal(a, b), timeZone });
    }
  } else if (['DATE', 'DATETIME', 'TIMESTAMP', 'TIME'].includes(info.type)) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  } else if (info.type === 'BIGINT' || info.unsigned === true) {
    const min = info.unsigned ? 0n : INT64_MIN;
    const max = info.unsigned ? UINT64_MAX : INT64_MAX;
    convertLeft = convertBigInt;
    convertRight = convertBigInt;
    subtract = (a, b) => {
      const difference = (a as bigint) - (b as bigint);
      if (difference < min || difference > max) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return difference;
    };
  } else {
    const scale = info.type === 'DECIMAL' ? info.scale : undefined;
    convertLeft = convertNumber;
    convertRight = convertNumber;
    subtract = (a, b) => {
      const difference = (a as number) - (b as number);
      if (!Number.isFinite(difference)) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return scale === undefined
        ? difference
        : roundDecimalText(difference, scale);
    };
  }

  const left = numericOperandValue(expr.left, state, 'DOUBLE');
  const right = numericOperandValue(
    rightInterval ? rightInterval.expr : expr.right,
    state,
    rightInterval ? undefined : 'DOUBLE'
  );
  if (left.kind === 'static') {
    const a = convertLeft(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convertRight(right.value);
      if (b === null) {
        return { kind: 'static', value: null };
      }
      try {
        return { kind: 'static', value: subtract(a, b) };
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
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convertRight(right.func(runState, row));
        return b === null ? null : subtract(a, b);
      },
    };
  }
  if (right.kind === 'static') {
    const b = convertRight(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convertLeft(left.func(runState, row));
        return a === null ? null : subtract(a, b);
      },
    };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convertLeft(left.func(runState, row));
      const b = convertRight(right.func(runState, row));
      return a === null || b === null ? null : subtract(a, b);
    },
  };
}

function multiply(expr: Binary, state: CompileState): GetValueResult {
  if (usesExactArithmetic(expr, state)) {
    return exactOperation(expr.left, expr.right, state, (a, b) => {
      const scale = a.scale + b.scale;
      const product = new SQLDecimal(a.coefficient * b.coefficient, scale);
      return roundToPlaces(product, Math.min(MAX_DECIMAL_SCALE, scale), true);
    });
  }
  const info = getExprMysqlType(expr, state);
  const leftScale = getExprMysqlType(expr.left, state).scale ?? 0;
  const rightScale = getExprMysqlType(expr.right, state).scale ?? 0;
  const leftDigits = unitDigits(expr.left, state, leftScale);
  const rightDigits = unitDigits(expr.right, state, rightScale);
  if (
    info.type === 'DECIMAL' &&
    !isWideDecimal(info) &&
    leftDigits !== undefined &&
    rightDigits !== undefined &&
    leftDigits + rightDigits <= MAX_NARROW_PRECISION
  ) {
    const resultScale = leftScale + rightScale;
    return pairOperation(expr.left, expr.right, state, (a, b) => {
      const x = scaledUnits(a, leftScale);
      const y = scaledUnits(b, rightScale);
      return x === null || y === null ? null : (x * y) / 10 ** resultScale || 0;
    });
  }
  if (
    ['DATE', 'DATETIME', 'TIME', 'TIMESTAMP'].includes(info.type) ||
    ('type' in expr.right && expr.right.type === 'interval')
  ) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  let convert: (value: MysqlValue | undefined) => Num | null;
  let times: (a: Num, b: Num) => Num;
  if (info.type === 'BIGINT') {
    const min = info.unsigned ? 0n : INT64_MIN;
    const max = info.unsigned ? UINT64_MAX : INT64_MAX;
    convert = convertBigInt;
    times = (a, b) => {
      const product = (a as bigint) * (b as bigint);
      if (product < min || product > max) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return product;
    };
  } else {
    const scale = info.type === 'DECIMAL' ? info.scale : undefined;
    convert = numericConverter(isStrictWrite(state), 'DOUBLE');
    times = (a, b) => {
      const product = (a as number) * (b as number);
      if (!Number.isFinite(product)) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return scale === undefined ? product : roundDecimalText(product, scale);
    };
  }

  const left = numericOperandValue(expr.left, state, 'DOUBLE');
  const right = numericOperandValue(expr.right, state, 'DOUBLE');
  if (left.kind === 'static') {
    const a = convert(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convert(right.value);
      if (b === null) {
        return { kind: 'static', value: null };
      }
      try {
        return { kind: 'static', value: times(a, b) };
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
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convert(right.func(runState, row));
        return b === null ? null : times(a, b);
      },
    };
  }
  if (right.kind === 'static') {
    const b = convert(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convert(left.func(runState, row));
        return a === null ? null : times(a, b);
      },
    };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convert(left.func(runState, row));
      const b = convert(right.func(runState, row));
      return a === null || b === null ? null : times(a, b);
    },
  };
}

function divide(expr: Binary, state: CompileState): GetValueResult {
  const info = getExprMysqlType(expr, state);
  const convertNumber = numericConverter(isStrictWrite(state), 'DOUBLE');
  if (
    ['DATE', 'DATETIME', 'TIME', 'TIMESTAMP'].includes(info.type) ||
    ('type' in expr.right && expr.right.type === 'interval')
  ) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const failOnZero = isStrictWrite(state);
  const scale = info.type === 'DECIMAL' ? info.scale : undefined;
  if (usesExactArithmetic(expr, state)) {
    const resultScale = info.scale ?? 0;
    return exactOperation(expr.left, expr.right, state, (a, b) => {
      if (b.coefficient === 0n) {
        return divisionByZero(failOnZero);
      }
      const exponent = resultScale + b.scale - a.scale;
      const shifted = 10n ** BigInt(Math.abs(exponent));
      const numerator = exponent >= 0 ? a.coefficient * shifted : a.coefficient;
      const denominator = exponent >= 0 ? b.coefficient : b.coefficient * shifted;
      const magnitude = numerator < 0n ? -numerator : numerator;
      const divisor = denominator < 0n ? -denominator : denominator;
      const quotient = magnitude / divisor;
      const roundsUp = resultScale > 0 && (magnitude % divisor) * 2n >= divisor;
      const rounded = roundsUp ? quotient + 1n : quotient;
      const negative = numerator < 0n !== denominator < 0n;
      return new SQLDecimal(negative ? -rounded : rounded, resultScale);
    });
  }
  function quotientOf(a: Num, b: Num): Num | null {
    if (Number(b) === 0) {
      if (failOnZero) {
        throw new SQLError({ err: 'ER_DIVISION_BY_ZERO' });
      }
      return null;
    }
    const quotient = (a as number) / (b as number);
    if (!Number.isFinite(quotient)) {
      throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
    }
    if (scale === undefined) {
      return quotient;
    }
    if (scale === 0) {
      const truncated = Math.trunc(quotient);
      return truncated === 0 ? 0 : truncated;
    }
    return roundDecimalText(quotient, scale);
  }

  const left = numericOperandValue(expr.left, state, 'DOUBLE');
  const right = numericOperandValue(expr.right, state, 'DOUBLE');
  if (left.kind === 'static') {
    const a = convertNumber(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convertNumber(right.value);
      if (b === null) {
        return { kind: 'static', value: null };
      }
      try {
        return { kind: 'static', value: quotientOf(a, b) };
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
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convertNumber(right.func(runState, row));
        return b === null ? null : quotientOf(a, b);
      },
    };
  }
  if (right.kind === 'static') {
    const b = convertNumber(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convertNumber(left.func(runState, row));
        return a === null ? null : quotientOf(a, b);
      },
    };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convertNumber(left.func(runState, row));
      const b = convertNumber(right.func(runState, row));
      return a === null || b === null ? null : quotientOf(a, b);
    },
  };
}

function intDivide(expr: Binary, state: CompileState): GetValueResult {
  const info = getExprMysqlType(expr, state);
  if (
    ['DATE', 'DATETIME', 'TIME', 'TIMESTAMP'].includes(info.type) ||
    ('type' in expr.right && expr.right.type === 'interval')
  ) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const failOnZero = isStrictWrite(state);
  if (usesExactArithmetic(expr, state)) {
    const min = info.unsigned ? 0n : INT64_MIN;
    const max = info.unsigned ? UINT64_MAX : INT64_MAX;
    return exactOperation(expr.left, expr.right, state, (a, b) => {
      const scale = Math.max(a.scale, b.scale);
      const divisor = alignTo(b, scale);
      if (divisor === 0n) {
        return divisionByZero(failOnZero);
      }
      const quotient = alignTo(a, scale) / divisor;
      if (quotient < min || quotient > max) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return quotient;
    });
  }
  let convert: (value: MysqlValue | undefined) => Num | null;
  let quotientOf: (a: Num, b: Num) => Num | null;
  const fractionalOperand = [expr.left, expr.right].some((operand) => {
    const type = getExprMysqlType(operand, state).type;
    return type === 'DECIMAL' || type === 'DOUBLE';
  });
  if (info.type === 'BIGINT' && fractionalOperand) {
    convert = convertNum;
    quotientOf = (a, b) => {
      if (b === 0) {
        if (failOnZero) {
          throw new SQLError({ err: 'ER_DIVISION_BY_ZERO' });
        }
        return null;
      }
      const quotient = Math.trunc((a as number) / (b as number));
      if (!Number.isFinite(quotient)) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return quotient;
    };
  } else if (info.type === 'BIGINT') {
    const min = info.unsigned ? 0n : INT64_MIN;
    const max = info.unsigned ? UINT64_MAX : INT64_MAX;
    convert = (value) => {
      const exact = convertBigInt(value);
      if (
        typeof value === 'string' &&
        exact !== null &&
        (exact < min || exact > max) &&
        isStrictWrite(state)
      ) {
        throw new SQLError({
          err: 'ER_TRUNCATED_WRONG_VALUE',
          args: ['DECIMAL', value],
        });
      }
      return exact;
    };
    quotientOf = (a, b) => {
      if (b === 0n) {
        if (failOnZero) {
          throw new SQLError({ err: 'ER_DIVISION_BY_ZERO' });
        }
        return null;
      }
      const quotient = (a as bigint) / (b as bigint);
      if (quotient < min || quotient > max) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return quotient;
    };
  } else {
    convert = convertNum;
    quotientOf = (a, b) => {
      if (Number(b) === 0) {
        if (failOnZero) {
          throw new SQLError({ err: 'ER_DIVISION_BY_ZERO' });
        }
        return null;
      }
      const quotient = Math.trunc((a as number) / (b as number));
      if (!Number.isFinite(quotient)) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return quotient;
    };
  }

  const left = numericOperandValue(expr.left, state, 'DECIMAL');
  const right = numericOperandValue(expr.right, state, 'DECIMAL');
  if (left.kind === 'static') {
    const a = convert(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convert(right.value);
      if (b === null) {
        return { kind: 'static', value: null };
      }
      try {
        return { kind: 'static', value: quotientOf(a, b) };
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
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convert(right.func(runState, row));
        return b === null ? null : quotientOf(a, b);
      },
    };
  }
  if (right.kind === 'static') {
    const b = convert(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convert(left.func(runState, row));
        return a === null ? null : quotientOf(a, b);
      },
    };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convert(left.func(runState, row));
      const b = convert(right.func(runState, row));
      return a === null || b === null ? null : quotientOf(a, b);
    },
  };
}

function modulo(expr: Binary, state: CompileState): GetValueResult {
  const info = getExprMysqlType(expr, state);
  if (
    ['DATE', 'DATETIME', 'TIME', 'TIMESTAMP'].includes(info.type) ||
    ('type' in expr.right && expr.right.type === 'interval')
  ) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const failOnZero = isStrictWrite(state);
  const narrow = narrowAligned(expr, state, (x, y) =>
    y === 0 ? divisionByZero(failOnZero) : x % y
  );
  if (narrow) {
    return narrow;
  }
  if (usesExactRemainder(expr.left, expr.right, state)) {
    return exactOperation(expr.left, expr.right, state, (a, b) =>
      exactRemainder(a, b, failOnZero, info)
    );
  }
  let convert: (value: MysqlValue | undefined) => Num | null;
  let remainderOf: (a: Num, b: Num) => Num | null;
  if (info.type === 'BIGINT') {
    convert = convertBigInt;
    remainderOf = (a, b) => {
      if (Number(b) === 0) {
        if (failOnZero) {
          throw new SQLError({ err: 'ER_DIVISION_BY_ZERO' });
        }
        return null;
      }
      return (a as bigint) % (b as bigint);
    };
  } else {
    const scale = info.type === 'DECIMAL' ? info.scale : undefined;
    convert = numericConverter(isStrictWrite(state), 'DOUBLE');
    remainderOf = (a, b) => {
      if (Number(b) === 0) {
        if (failOnZero) {
          throw new SQLError({ err: 'ER_DIVISION_BY_ZERO' });
        }
        return null;
      }
      const remainder = (a as number) % (b as number);
      if (!Number.isFinite(remainder)) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return scale === undefined
        ? remainder
        : roundDecimalText(remainder, scale);
    };
  }

  const left = numericOperandValue(expr.left, state, 'DOUBLE');
  const right = numericOperandValue(expr.right, state, 'DOUBLE');
  if (left.kind === 'static') {
    const a = convert(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convert(right.value);
      if (b === null) {
        return { kind: 'static', value: null };
      }
      try {
        return { kind: 'static', value: remainderOf(a, b) };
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
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convert(right.func(runState, row));
        return b === null ? null : remainderOf(a, b);
      },
    };
  }
  if (right.kind === 'static') {
    const b = convert(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convert(left.func(runState, row));
        return a === null ? null : remainderOf(a, b);
      },
    };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convert(left.func(runState, row));
      const b = convert(right.func(runState, row));
      return a === null || b === null ? null : remainderOf(a, b);
    },
  };
}

function bitwiseAnd(expr: Binary, state: CompileState): GetValueResult {
  const convertLeft = bitIntegerConverter(
    getExprMysqlType(expr.left, state).type,
    isStrictWrite(state)
  );
  const convertRight = bitIntegerConverter(
    getExprMysqlType(expr.right, state).type,
    isStrictWrite(state)
  );
  const left = numericOperandValue(expr.left, state, 'INTEGER');
  const right = numericOperandValue(expr.right, state, 'INTEGER');
  if (left.kind === 'static') {
    const a = convertLeft(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convertRight(right.value);
      return { kind: 'static', value: b === null ? null : a & b };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convertRight(right.func(runState, row));
        return b === null ? null : a & b;
      },
    };
  }
  if (right.kind === 'static') {
    const b = convertRight(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convertLeft(left.func(runState, row));
        return a === null ? null : a & b;
      },
    };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convertLeft(left.func(runState, row));
      const b = convertRight(right.func(runState, row));
      return a === null || b === null ? null : a & b;
    },
  };
}

function bitwiseOr(expr: Binary, state: CompileState): GetValueResult {
  const convertLeft = bitIntegerConverter(
    getExprMysqlType(expr.left, state).type,
    isStrictWrite(state)
  );
  const convertRight = bitIntegerConverter(
    getExprMysqlType(expr.right, state).type,
    isStrictWrite(state)
  );
  const left = numericOperandValue(expr.left, state, 'INTEGER');
  const right = numericOperandValue(expr.right, state, 'INTEGER');
  if (left.kind === 'static') {
    const a = convertLeft(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convertRight(right.value);
      return { kind: 'static', value: b === null ? null : a | b };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convertRight(right.func(runState, row));
        return b === null ? null : a | b;
      },
    };
  }
  if (right.kind === 'static') {
    const b = convertRight(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convertLeft(left.func(runState, row));
        return a === null ? null : a | b;
      },
    };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convertLeft(left.func(runState, row));
      const b = convertRight(right.func(runState, row));
      return a === null || b === null ? null : a | b;
    },
  };
}

function bitwiseXor(expr: Binary, state: CompileState): GetValueResult {
  const convertLeft = bitIntegerConverter(
    getExprMysqlType(expr.left, state).type,
    isStrictWrite(state)
  );
  const convertRight = bitIntegerConverter(
    getExprMysqlType(expr.right, state).type,
    isStrictWrite(state)
  );
  const left = numericOperandValue(expr.left, state, 'INTEGER');
  const right = numericOperandValue(expr.right, state, 'INTEGER');
  if (left.kind === 'static') {
    const a = convertLeft(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convertRight(right.value);
      return { kind: 'static', value: b === null ? null : a ^ b };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convertRight(right.func(runState, row));
        return b === null ? null : a ^ b;
      },
    };
  }
  if (right.kind === 'static') {
    const b = convertRight(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convertLeft(left.func(runState, row));
        return a === null ? null : a ^ b;
      },
    };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convertLeft(left.func(runState, row));
      const b = convertRight(right.func(runState, row));
      return a === null || b === null ? null : a ^ b;
    },
  };
}

function shiftLeftBits(value: bigint, count: bigint): bigint {
  return count >= 64n ? 0n : BigInt.asUintN(64, value << count);
}

function shiftLeft(expr: Binary, state: CompileState): GetValueResult {
  const convertLeft = bitIntegerConverter(
    getExprMysqlType(expr.left, state).type,
    isStrictWrite(state)
  );
  const convertRight = bitIntegerConverter(
    getExprMysqlType(expr.right, state).type,
    isStrictWrite(state)
  );
  const left = numericOperandValue(expr.left, state, 'INTEGER');
  const right = numericOperandValue(expr.right, state, 'INTEGER');
  if (left.kind === 'static') {
    const a = convertLeft(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convertRight(right.value);
      return { kind: 'static', value: b === null ? null : shiftLeftBits(a, b) };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convertRight(right.func(runState, row));
        return b === null ? null : shiftLeftBits(a, b);
      },
    };
  }
  if (right.kind === 'static') {
    const b = convertRight(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convertLeft(left.func(runState, row));
        return a === null ? null : shiftLeftBits(a, b);
      },
    };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convertLeft(left.func(runState, row));
      const b = convertRight(right.func(runState, row));
      return a === null || b === null ? null : shiftLeftBits(a, b);
    },
  };
}

function shiftRightBits(value: bigint, count: bigint): bigint {
  return count >= 64n ? 0n : value >> count;
}

function shiftRight(expr: Binary, state: CompileState): GetValueResult {
  const convertLeft = bitIntegerConverter(
    getExprMysqlType(expr.left, state).type,
    isStrictWrite(state)
  );
  const convertRight = bitIntegerConverter(
    getExprMysqlType(expr.right, state).type,
    isStrictWrite(state)
  );
  const left = numericOperandValue(expr.left, state, 'INTEGER');
  const right = numericOperandValue(expr.right, state, 'INTEGER');
  if (left.kind === 'static') {
    const a = convertLeft(left.value);
    if (a === null) {
      return { kind: 'static', value: null };
    }
    if (right.kind === 'static') {
      const b = convertRight(right.value);
      return {
        kind: 'static',
        value: b === null ? null : shiftRightBits(a, b),
      };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const b = convertRight(right.func(runState, row));
        return b === null ? null : shiftRightBits(a, b);
      },
    };
  }
  if (right.kind === 'static') {
    const b = convertRight(right.value);
    if (b === null) {
      return { kind: 'static', value: null };
    }
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = convertLeft(left.func(runState, row));
        return a === null ? null : shiftRightBits(a, b);
      },
    };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const a = convertLeft(left.func(runState, row));
      const b = convertRight(right.func(runState, row));
      return a === null || b === null ? null : shiftRightBits(a, b);
    },
  };
}

export const OperatorHandlers: Record<string, OperatorHandler> = {
  '&': bitwiseAnd,
  '|': bitwiseOr,
  '^': bitwiseXor,
  '<<': shiftLeft,
  '>>': shiftRight,
  '+': plus,
  '-': minus,
  '*': multiply,
  '/': divide,
  DIV: intDivide,
  MOD: modulo,
  '%': modulo,
  AND: andOperator,
  '&&': andOperator,
  OR: orOperator,
  '||': orOperator,
  IN: inOperator,
  'NOT IN': notInOperator,
  '->': jsonExtractOperator,
  '->>': jsonUnquoteExtractOperator,
  'MEMBER OF': memberOfOperator,
  IS: isOperator,
  'IS NOT': isNotOperator,
  '=': equalsOperator,
  '<=>': nullSafeEqualsOperator,
  '!=': notEqualsOperator,
  '<>': notEqualsOperator,
  '<': lessOperator,
  '<=': lessEqualOperator,
  '>': greaterOperator,
  '>=': greaterEqualOperator,
  XOR: xorOperator,
  LIKE: likeOperator,
  'NOT LIKE': notLikeOperator,
  REGEXP: regexpOperator,
  'SOUNDS LIKE': soundsLikeOperator,
  RLIKE: regexpOperator,
  'NOT REGEXP': notRegexpOperator,
  'NOT RLIKE': notRegexpOperator,
  BETWEEN: betweenOperator,
  'NOT BETWEEN': notBetweenOperator,
};

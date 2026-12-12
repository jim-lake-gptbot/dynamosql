import { SQLError } from '../../../error';
import { assertArgCount } from '../../helpers/arg_count';
import { dateFormat } from '../../helpers/date_format';
import {
  convertDate,
  convertDateTime,
  convertNum,
  convertString,
  roundDecimalText,
  truncateDecimalText,
} from '../../helpers/sql_conversion';
import { offsetAtTime } from '../../helpers/timezone';
import { SQLDate } from '../../types/sql_date';
import { createSQLDateTime, SQLDateTime } from '../../types/sql_datetime';
import { getExprMysqlType } from '../mysql_type';
import { temporalArgumentScale } from '../mysql_type/functions';

import { getValue } from './get_value';

import type { MysqlValue } from '../../types/value_type';
import type { GetValueResult, RowFunc } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

interface Operand {
  expr: unknown;
  convert: (value: MysqlValue) => MysqlValue;
}

interface RowOperand {
  index: number;
  func: RowFunc;
  convert: (value: MysqlValue) => MysqlValue;
}

function compileArgs(
  expr: FunctionExpr,
  state: CompileState,
  operands: Operand[],
  compute: (values: MysqlValue[]) => MysqlValue
): GetValueResult {
  getExprMysqlType(expr, state);
  const values: MysqlValue[] = [];
  const rowOperands: RowOperand[] = [];
  let hasStaticNull = false;
  for (const [index, operand] of operands.entries()) {
    const result = getValue(operand.expr, state);
    if (result.kind === 'static') {
      const value = operand.convert(result.value);
      hasStaticNull ||= value === null;
      values.push(value);
    } else {
      values.push(null);
      rowOperands.push({ index, func: result.func, convert: operand.convert });
    }
  }
  if (hasStaticNull) {
    return { kind: 'static', value: null };
  }
  if (rowOperands.length === 0) {
    try {
      return { kind: 'static', value: compute(values) };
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
      const current = [...values];
      for (const { index, func, convert } of rowOperands) {
        current[index] = convert(func(runState, row));
      }
      return current.includes(null) ? null : compute(current);
    },
  };
}

function fspDecimals(expr: FunctionExpr): number {
  assertArgCount(expr, 0, 1);
  const arg = expr.args.value.at(0);
  if (arg === undefined) {
    return 0;
  }
  const literal = arg as { type?: unknown; value?: unknown };
  if (
    literal.type !== 'number' ||
    typeof literal.value !== 'number' ||
    !Number.isInteger(literal.value) ||
    literal.value < 0
  ) {
    throw new SQLError({ err: 'ER_PARSE_ERROR' });
  }
  if (literal.value > 6) {
    throw new SQLError({ err: 'ER_TOO_BIG_PRECISION' });
  }
  return literal.value;
}

function nowHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  const decimals = fspDecimals(expr);
  return compileArgs(expr, state, [], () => {
    return new SQLDateTime({
      time: truncateDecimalText(state.session.timestamp, decimals),
      decimals,
    });
  });
}

function sysdateHandler(expr: FunctionExpr): GetValueResult {
  const decimals = fspDecimals(expr);
  return {
    kind: 'row',
    func: () =>
      new SQLDateTime({
        time: truncateDecimalText(Date.now() / 1000, decimals),
        decimals,
      }),
  };
}

function fromUnixtimeHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, 2);
  const [unixArg] = expr.args.value;
  const formatArg = expr.args.value.at(1);
  const argInfo = getExprMysqlType(unixArg, state);
  const { timeZone } = state.session;
  let decimals = 0;
  if (argInfo.type === 'DECIMAL') {
    decimals = Math.min(argInfo.scale ?? 0, 6);
  } else if (argInfo.type === 'DOUBLE') {
    decimals = 6;
  } else if (argInfo.type === 'CHAR' || argInfo.type === 'VARCHAR') {
    decimals = 6;
  }
  const operands: Operand[] = [
    {
      expr: unixArg,
      convert: (value) => {
        const seconds = convertNum(value);
        return seconds === null
          ? null
          : createSQLDateTime({ time: seconds, decimals });
      },
    },
  ];
  if (formatArg === undefined) {
    return compileArgs(expr, state, operands, (values) => values[0] ?? null);
  }
  operands.push({
    expr: formatArg,
    convert: (value) => convertString({ value, timeZone }),
  });
  return compileArgs(expr, state, operands, (values) => {
    const dt = values[0] as SQLDateTime;
    return dateFormat(
      dt.toDate(timeZone),
      values[1] as string,
      dt.getFraction()
    );
  });
}

function dateHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const { timeZone } = state.session;
  return compileArgs(
    expr,
    state,
    [
      {
        expr: expr.args.value[0],
        convert: (value) => convertDate({ value, timeZone }),
      },
    ],
    (values) => values[0] ?? null
  );
}

function curdateHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 0);
  const { timeZone } = state.session;
  return compileArgs(expr, state, [], () => {
    return new SQLDate({ time: state.session.timestamp, timeZone });
  });
}

function unixTimestampHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 0, 1);
  if (expr.args.value.length === 0) {
    return compileArgs(expr, state, [], () => {
      return BigInt(Math.floor(state.session.timestamp));
    });
  }
  const { timeZone } = state.session;
  const info = getExprMysqlType(expr, state);
  return compileArgs(
    expr,
    state,
    [
      {
        expr: expr.args.value[0],
        convert: (value) =>
          value === null
            ? null
            : (convertDateTime({ value, timeZone })?.toUTCTime() ?? 0),
      },
    ],
    (values) => {
      const seconds = values[0] as number;
      return info.type === 'DECIMAL'
        ? roundDecimalText(seconds, info.scale ?? 0)
        : BigInt(Math.floor(seconds));
    }
  );
}

function datePart(
  expr: FunctionExpr,
  state: CompileState,
  part: (date: Date) => number
): GetValueResult {
  assertArgCount(expr, 1);
  const { timeZone } = state.session;
  return compileArgs(
    expr,
    state,
    [
      {
        expr: expr.args.value[0],
        convert: (value) => convertDateTime({ value, timeZone }),
      },
    ],
    (values) => part((values[0] as SQLDateTime).toDate(timeZone))
  );
}

function utcDateHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 0);
  return compileArgs(expr, state, [], () => {
    return new SQLDate({ time: state.session.timestamp, timeZone: 'UTC' });
  });
}

function utcTimestampHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  const decimals = fspDecimals(expr);
  return compileArgs(expr, state, [], () => {
    return new SQLDateTime({
      time: truncateDecimalText(state.session.timestamp, decimals),
      decimals,
    });
  });
}

function fromDaysHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  return compileArgs(
    expr,
    state,
    [
      {
        expr: expr.args.value[0],
        convert: (value) => {
          const dayNum = convertNum(value);
          if (dayNum === null) {
            return null;
          }
          const day = Math.round(dayNum);
          if (day < 366 || day >= 3652500) {
            return '0000-00-00';
          }
          if (day > 3652424) {
            return null;
          }
          return new SQLDate({ time: (day - 719528) * 86400, timeZone: 'UTC' });
        },
      },
    ],
    (values) => values[0] ?? null
  );
}

function toDaysHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  const { timeZone } = state.session;
  return compileArgs(
    expr,
    state,
    [
      {
        expr: expr.args.value[0],
        convert: (value) => convertDate({ value, timeZone }),
      },
    ],
    (values) => Math.floor((values[0] as SQLDate).getTime() / 86400) + 719528
  );
}

function toSecondsHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  const { timeZone } = state.session;
  return compileArgs(
    expr,
    state,
    [
      {
        expr: expr.args.value[0],
        convert: (value) => convertDateTime({ value, timeZone }),
      },
    ],
    (values) =>
      BigInt(Math.floor((values[0] as SQLDateTime).getTime() + 62167219200))
  );
}

function periodMonths(value: MysqlValue): MysqlValue {
  const num = convertNum(value);
  if (num === null) {
    return null;
  }
  const period = Math.round(num);
  const year = Math.floor(period / 100);
  const month = period - year * 100;
  if (period <= 0 || month < 1 || month > 12) {
    throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: ['period'] });
  }
  const fullYear = year < 70 ? year + 2000 : year < 100 ? year + 1900 : year;
  return fullYear * 12 + month - 1;
}

function periodAddHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2);
  return compileArgs(
    expr,
    state,
    [
      { expr: expr.args.value[0], convert: periodMonths },
      {
        expr: expr.args.value[1],
        convert: (value) =>
          value === null ? null : Math.round(convertNum(value) ?? 0),
      },
    ],
    ([months, add]) => {
      const total = (months as number) + (add as number);
      const year = Math.floor(total / 12);
      return BigInt(year * 100 + (total - year * 12) + 1);
    }
  );
}

function periodDiffHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2);
  return compileArgs(
    expr,
    state,
    [
      { expr: expr.args.value[0], convert: periodMonths },
      { expr: expr.args.value[1], convert: periodMonths },
    ],
    ([from, to]) => BigInt((from as number) - (to as number))
  );
}

const TZ_OFFSET_REGEX = /^([+-])(\d{1,2}):(\d{2})$/;

function tzOffsetOperand(expr: unknown): Operand {
  return {
    expr,
    convert: (value) => {
      if (String(value).toUpperCase() === 'SYSTEM') {
        return offsetAtTime('SYSTEM', Date.now() / 1000);
      }
      const match = value === null ? null : TZ_OFFSET_REGEX.exec(String(value));
      if (!match) {
        return null;
      }
      const isNegative = match[1] === '-';
      const minutes = Number(match[3]);
      const total = Number(match[2]) * 60 + minutes;
      const limit = isNegative ? 13 * 60 + 59 : 14 * 60;
      if (minutes > 59 || total > limit) {
        return null;
      }
      return (isNegative ? -total : total) * 60;
    },
  };
}

function convertTzHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 3);
  const [dateArg, fromArg, toArg] = expr.args.value;
  const decimals = Math.min(temporalArgumentScale(dateArg, state), 6);
  return compileArgs(
    expr,
    state,
    [
      {
        expr: dateArg,
        convert: (value) =>
          convertDateTime({ value, decimals, timeZone: '+00:00' }),
      },
      tzOffsetOperand(fromArg),
      tzOffsetOperand(toArg),
    ],
    ([date, from, to]) => {
      const input = date as SQLDateTime;
      const utc = Math.floor(input.getTime()) - (from as number);
      if (utc < 1 || utc > 32536771199) {
        return input;
      }
      return createSQLDateTime({
        time: input.getTime() - (from as number) + (to as number),
        fraction: input.getFraction(),
        decimals,
      });
    }
  );
}

export const DateBasicFunctions: Record<string, FunctionHandler> = {
  convert_tz: convertTzHandler,
  now: nowHandler,
  sysdate: sysdateHandler,
  localtime: nowHandler,
  localtimestamp: nowHandler,
  current_timestamp: nowHandler,
  from_unixtime: fromUnixtimeHandler,
  date: dateHandler,
  curdate: curdateHandler,
  current_date: curdateHandler,
  unix_timestamp: unixTimestampHandler,
  year: (expr, state) => datePart(expr, state, (date) => date.getUTCFullYear()),
  month: (expr, state) =>
    datePart(expr, state, (date) => date.getUTCMonth() + 1),
  day: (expr, state) => datePart(expr, state, (date) => date.getUTCDate()),
  dayofmonth: (expr, state) =>
    datePart(expr, state, (date) => date.getUTCDate()),
  dayofweek: (expr, state) =>
    datePart(expr, state, (date) => date.getUTCDay() + 1),
  dayofyear: (expr, state) =>
    datePart(expr, state, (date) =>
      Math.floor(
        (date.getTime() - Date.UTC(date.getUTCFullYear(), 0, 0)) / 86400000
      )
    ),
  weekday: (expr, state) =>
    datePart(expr, state, (date) => (date.getUTCDay() + 6) % 7),
  quarter: (expr, state) =>
    datePart(expr, state, (date) => Math.floor(date.getUTCMonth() / 3) + 1),
  utc_date: utcDateHandler,
  utc_timestamp: utcTimestampHandler,
  from_days: fromDaysHandler,
  to_days: toDaysHandler,
  to_seconds: toSecondsHandler,
  period_add: periodAddHandler,
  period_diff: periodDiffHandler,
};

import { SQLError } from '../../../error';
import { assertArgCount } from '../../helpers/arg_count';
import {
  convertNum,
  convertString,
  convertTime,
  truncateDecimalText,
} from '../../helpers/sql_conversion';
import { offsetAtTime } from '../../helpers/timezone';
import { createSQLTime } from '../../types/sql_time';
import { getExprMysqlType } from '../mysql_type';

import { getValue } from './get_value';

import type { SQLTime } from '../../types/sql_time';
import type { MysqlValue } from '../../types/value_type';
import type { GetValueResult, RowFunc } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

const DAY = 24 * 60 * 60;

interface Operand {
  expr: unknown;
  convert: (value: MysqlValue) => MysqlValue;
}

interface RowOperand {
  index: number;
  func: RowFunc;
  convert: (value: MysqlValue) => MysqlValue;
}

function compileOperands(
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

function timeOperand(expr: unknown, state: CompileState): Operand {
  const { timeZone } = state.session;
  return { expr, convert: (value) => convertTime({ value, timeZone }) };
}

function hourHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  return compileOperands(
    expr,
    state,
    [timeOperand(expr.args.value[0], state)],
    ([time]) => Math.floor(Math.abs((time as SQLTime).getTime()) / 3600)
  );
}

const TIME_FORMAT_DATE_ONLY = new Set([
  'W',
  'a',
  'b',
  'M',
  'D',
  'x',
  'X',
  'j',
  'U',
  'u',
  'V',
  'v',
  'w',
]);

function timeFormatHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2);
  return compileOperands(
    expr,
    state,
    [
      timeOperand(expr.args.value[0], state),
      {
        expr: expr.args.value[1],
        convert: (value) =>
          convertString({ value, timeZone: state.session.timeZone }),
      },
    ],
    ([time, format]) => {
      const seconds = Math.abs((time as SQLTime).getTime());
      const hours = Math.floor(seconds / 3600);
      const minutes = Math.floor((seconds % 3600) / 60);
      const secs = Math.floor(seconds % 60);
      const micros = Math.round((seconds % 1) * 1e6);
      const hour12 = hours % 12 || 12;
      const meridiem = hours % 24 < 12 ? 'AM' : 'PM';
      const hh = String(hours).padStart(2, '0');
      const hh12 = String(hour12).padStart(2, '0');
      const mm = String(minutes).padStart(2, '0');
      const ss = String(secs).padStart(2, '0');
      const parts: Record<string, string> = {
        H: hh,
        k: String(hours),
        h: hh12,
        I: hh12,
        l: String(hour12),
        i: mm,
        s: ss,
        S: ss,
        f: String(micros).padStart(6, '0'),
        p: meridiem,
        r: `${hh12}:${mm}:${ss} ${meridiem}`,
        T: `${hh}:${mm}:${ss}`,
        Y: '0000',
        y: '00',
        m: '00',
        c: '0',
        d: '00',
        e: '0',
        '%': '%',
      };
      const text = String(format);
      if (text === '') {
        return null;
      }
      const signed = (time as SQLTime).getTime();
      let result = signed < 0 || Object.is(signed, -0) ? '-' : '';
      for (let i = 0; i < text.length; i++) {
        if (text[i] !== '%' || i + 1 >= text.length) {
          result += text[i];
        } else {
          i++;
          const spec = text[i] ?? '';
          if (TIME_FORMAT_DATE_ONLY.has(spec)) {
            return null;
          }
          result += parts[spec] ?? spec;
        }
      }
      return result;
    }
  );
}

function minuteHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  return compileOperands(
    expr,
    state,
    [timeOperand(expr.args.value[0], state)],
    ([time]) => Math.floor(Math.abs((time as SQLTime).getTime()) / 60) % 60
  );
}

function secondHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  return compileOperands(
    expr,
    state,
    [timeOperand(expr.args.value[0], state)],
    ([time]) => Math.floor(Math.abs((time as SQLTime).getTime())) % 60
  );
}

function microsecondHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  return compileOperands(
    expr,
    state,
    [timeOperand(expr.args.value[0], state)],
    ([time]) =>
      Math.round((Math.abs((time as SQLTime).getTime()) % 1) * 1000000)
  );
}

function timeHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  return compileOperands(
    expr,
    state,
    [timeOperand(expr.args.value[0], state)],
    ([time]) => time ?? null
  );
}

function timeToSecHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  return compileOperands(
    expr,
    state,
    [timeOperand(expr.args.value[0], state)],
    ([time]) => Math.trunc((time as SQLTime).getTime())
  );
}

function secToTimeHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  const decimals = getExprMysqlType(expr, state).scale ?? 0;
  return compileOperands(
    expr,
    state,
    [{ expr: expr.args.value[0], convert: convertNum }],
    ([seconds]) => {
      const num = seconds as number;
      const magnitude = Math.abs(num);
      return createSQLTime({
        time: num < 0 ? -magnitude : magnitude,
        decimals,
      });
    }
  );
}

function makeTimeHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 3);
  const decimals = getExprMysqlType(expr, state).scale ?? 0;
  return compileOperands(
    expr,
    state,
    expr.args.value.map((arg) => ({ expr: arg, convert: convertNum })),
    ([hour, minute, second]) => {
      const hours = Math.round(hour as number);
      const minutes = Math.round(minute as number);
      const secs = second as number;
      if (minutes < 0 || minutes > 59 || secs < 0 || secs >= 60) {
        return null;
      }
      const total = Math.abs(hours) * 3600 + minutes * 60 + secs;
      return createSQLTime({ time: hours < 0 ? -total : total, decimals });
    }
  );
}

function currentTimeHandler(
  expr: FunctionExpr,
  state: CompileState,
  utc: boolean
): GetValueResult {
  assertArgCount(expr, 0, 1);
  const { session } = state;
  const offset = utc
    ? 0
    : (offsetAtTime(session.timeZone, session.timestamp) ?? 0);
  return compileOperands(
    expr,
    state,
    expr.args.value.map((arg) => ({ expr: arg, convert: convertNum })),
    ([precision]) => {
      const decimals = (precision as number | undefined) ?? 0;
      if (decimals > 6) {
        throw new SQLError({
          err: 'ER_TOO_BIG_PRECISION',
          args: [utc ? 'utc_time' : 'curtime'],
        });
      }
      const seconds = truncateDecimalText(session.timestamp, decimals);
      const time = (((seconds + offset) % DAY) + DAY) % DAY;
      return createSQLTime({ time, decimals });
    }
  );
}

export const TimeFunctions: Record<string, FunctionHandler> = {
  curtime: (expr, state) => currentTimeHandler(expr, state, false),
  current_time: (expr, state) => currentTimeHandler(expr, state, false),
  utc_time: (expr, state) => currentTimeHandler(expr, state, true),
  hour: hourHandler,
  minute: minuteHandler,
  second: secondHandler,
  microsecond: microsecondHandler,
  time: timeHandler,
  time_to_sec: timeToSecHandler,
  sec_to_time: secToTimeHandler,
  maketime: makeTimeHandler,
  time_format: timeFormatHandler,
};

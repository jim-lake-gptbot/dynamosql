import { FAMILY_BY_MYSQL_TYPE } from '@/constants/mysql_type';
import { MAX_PACKET_BYTES } from '@/constants/string_limits';
import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import { convertNum, convertString } from '@/lib/helpers/sql_conversion';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprMysqlType } from '../mysql_type';

import { bytesAsLatin1, bytesOf, finishByteMode } from './func_string_encoding';
import { getValue } from './get_value';

import type { GetValueResult, RowFunc } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

interface Operand {
  expr: unknown;
  convert: (value: MysqlValue) => MysqlValue;
  text?: boolean;
}

interface RowOperand {
  index: number;
  func: RowFunc;
  convert: (value: MysqlValue) => MysqlValue;
}

function stringOperand(expr: unknown, state: CompileState): Operand {
  const info = getExprMysqlType(expr, state);
  const decimals = info.type === 'DECIMAL' ? info.scale : undefined;
  const { timeZone } = state.session;
  return {
    expr,
    convert: (value) => convertString({ value, decimals, timeZone }),
    text: true,
  };
}

function trimString(
  str: string,
  remstr: string,
  leading: boolean,
  trailing: boolean
): string {
  if (remstr === '') {
    return str;
  }
  let start = 0;
  let end = str.length;
  while (leading && str.startsWith(remstr, start) && start < end) {
    start += remstr.length;
  }
  while (
    trailing &&
    end - remstr.length >= start &&
    str.endsWith(remstr, end)
  ) {
    end -= remstr.length;
  }
  return str.slice(start, end);
}

function compileOperands(
  expr: FunctionExpr,
  state: CompileState,
  specs: Operand[],
  compute: (values: MysqlValue[]) => MysqlValue
): GetValueResult {
  getExprMysqlType(expr, state);
  const byteMode = specs.some(
    (operand) =>
      operand.text &&
      FAMILY_BY_MYSQL_TYPE[getExprMysqlType(operand.expr, state).type] ===
        'binary'
  );
  const operands = specs.map((operand) =>
    byteMode && operand.text
      ? { ...operand, convert: bytesAsLatin1(operand.expr, state) }
      : operand
  );
  const finish = byteMode ? finishByteMode(expr, state, compute) : compute;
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
    return { kind: 'static', value: finish(values) };
  }
  return {
    kind: 'row',
    func: (runState, row) => {
      const current = [...values];
      for (const { index, func, convert } of rowOperands) {
        current[index] = convert(func(runState, row));
      }
      return current.includes(null) ? null : finish(current);
    },
  };
}

function lengthHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  const operand = expr.args.value[0];
  const toBytes = bytesOf(operand, state);
  return compileOperands(
    expr,
    state,
    [{ expr: operand, convert: (value) => toBytes(value)?.length ?? null }],
    ([length = null]) => length
  );
}

function charLengthHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  return compileOperands(
    expr,
    state,
    [stringOperand(expr.args.value[0], state)],
    (values) => Array.from(String(values[0])).length
  );
}

function concatHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, Infinity);
  const operands = expr.args.value.map((arg) => stringOperand(arg, state));
  return compileOperands(expr, state, operands, (values) => values.join(''));
}

function leftHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 2);
  const [str, len] = expr.args.value;
  return compileOperands(
    expr,
    state,
    [stringOperand(str, state), { expr: len, convert: convertNum }],
    ([text, count]) => String(text).substring(0, Math.round(count as number))
  );
}

function rightHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 2);
  const [str, len] = expr.args.value;
  return compileOperands(
    expr,
    state,
    [stringOperand(str, state), { expr: len, convert: convertNum }],
    ([text, count]) => {
      const rounded = Math.round(count as number);
      return rounded <= 0 ? '' : String(text).slice(-rounded);
    }
  );
}

function lowerHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const arg = expr.args.value[0];
  const isBinary =
    FAMILY_BY_MYSQL_TYPE[getExprMysqlType(arg, state).type] === 'binary';
  const toCase = isBinary
    ? (text: string) => text
    : (text: string) => text.toLowerCase();
  return compileOperands(expr, state, [stringOperand(arg, state)], (values) =>
    toCase(String(values[0]))
  );
}

function upperHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const arg = expr.args.value[0];
  const isBinary =
    FAMILY_BY_MYSQL_TYPE[getExprMysqlType(arg, state).type] === 'binary';
  const toCase = isBinary
    ? (text: string) => text
    : (text: string) => text.toUpperCase();
  return compileOperands(expr, state, [stringOperand(arg, state)], (values) =>
    toCase(String(values[0]))
  );
}

function trimHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1, 4);
  const nodes = expr.args.value as { type?: string; value?: unknown }[];
  const keywords = nodes.map((node) =>
    node.type === 'origin' ? String(node.value).toUpperCase() : null
  );
  const hasMode = ['BOTH', 'LEADING', 'TRAILING'].includes(keywords[0] ?? '');
  const mode = hasMode ? keywords[0] : 'BOTH';
  const modeCount = hasMode ? 1 : 0;
  const fromIndex = keywords.indexOf('FROM');
  let strNode: unknown;
  let remNode: unknown = null;
  if (fromIndex === -1) {
    if (hasMode || nodes.length !== 1) {
      throw new SQLError({ err: 'ER_PARSE_ERROR' });
    }
    strNode = nodes[0];
  } else {
    if (nodes.length !== fromIndex + 2) {
      throw new SQLError({ err: 'ER_PARSE_ERROR' });
    }
    strNode = nodes[fromIndex + 1];
    remNode = fromIndex > modeCount ? nodes[modeCount] : null;
  }
  const operands = [stringOperand(strNode, state)];
  if (remNode) {
    operands.push(stringOperand(remNode, state));
  }
  return compileOperands(expr, state, operands, ([text, remstr = ' ']) =>
    trimString(
      String(text),
      String(remstr),
      mode !== 'TRAILING',
      mode !== 'LEADING'
    )
  );
}

function ltrimHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  return compileOperands(
    expr,
    state,
    [stringOperand(expr.args.value[0], state)],
    (values) => trimString(String(values[0]), ' ', true, false)
  );
}

function rtrimHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  return compileOperands(
    expr,
    state,
    [stringOperand(expr.args.value[0], state)],
    (values) => trimString(String(values[0]), ' ', false, true)
  );
}

function reverseHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  return compileOperands(
    expr,
    state,
    [stringOperand(expr.args.value[0], state)],
    (values) => Array.from(String(values[0])).reverse().join('')
  );
}

function repeatHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2);
  const [str, countExpr] = expr.args.value;
  return compileOperands(
    expr,
    state,
    [stringOperand(str, state), { expr: countExpr, convert: convertNum }],
    ([text, times]) => {
      const repeated = String(text);
      const repeats = Math.max(Math.round(times as number), 0);
      return Buffer.byteLength(repeated) * repeats > MAX_PACKET_BYTES
        ? null
        : repeated.repeat(repeats);
    }
  );
}

function substringHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2, 3);
  const args = expr.args.value;
  const operands: Operand[] = [
    stringOperand(args[0], state),
    { expr: args[1], convert: convertNum },
  ];
  if (args.length === 3) {
    operands.push({ expr: args[2], convert: convertNum });
  }
  return compileOperands(expr, state, operands, ([text, pos, len]) => {
    const str = String(text);
    const posInt = Math.round(pos as number);
    if (posInt === 0 || -posInt > str.length) {
      return '';
    }
    const start = posInt < 0 ? str.length + posInt : posInt - 1;
    if (len === undefined) {
      return str.slice(start);
    }
    const count = Math.round(len as number);
    return str.slice(start, Math.max(start, start + count));
  });
}

function replaceHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 3);
  const operands = expr.args.value.map((arg) => stringOperand(arg, state));
  return compileOperands(
    expr,
    state,
    operands,
    ([text, search, replacement]) => {
      const needle = String(search);
      return needle === ''
        ? String(text)
        : String(text).split(needle).join(String(replacement));
    }
  );
}

export const StringBasicAFunctions: Record<string, FunctionHandler> = {
  length: lengthHandler,
  octet_length: lengthHandler,
  char_length: charLengthHandler,
  character_length: charLengthHandler,
  concat: concatHandler,
  left: leftHandler,
  right: rightHandler,
  lower: lowerHandler,
  lcase: lowerHandler,
  upper: upperHandler,
  ucase: upperHandler,
  trim: trimHandler,
  ltrim: ltrimHandler,
  rtrim: rtrimHandler,
  reverse: reverseHandler,
  repeat: repeatHandler,
  substring: substringHandler,
  substr: substringHandler,
  mid: substringHandler,
  replace: replaceHandler,
};

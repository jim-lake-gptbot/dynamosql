import { FAMILY_BY_MYSQL_TYPE } from '@/constants/mysql_type';
import { MAX_PACKET_BYTES, MAX_STRING_BYTES } from '@/constants/string_limits';
import { SQLError } from '@/error';
import type { SourceRow } from '@/lib/handler_types';
import { assertArgCount } from '@/lib/helpers/arg_count';
import { isCaseInsensitive, stringCompare } from '@/lib/helpers/collation';
import { convertNum, convertString } from '@/lib/helpers/sql_conversion';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprCollation } from '../collation';
import { getExprMysqlType } from '../mysql_type';

import {
  bytesAsLatin1,
  bytesOf,
  finishByteMode,
  textEncoding,
} from './func_string_encoding';
import { getValue } from './get_value';

import type { EvaluationState, GetValueResult } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

type Convert = (value: MysqlValue) => MysqlValue;
type ArgSpec = [
  argExpr: unknown,
  convert: Convert,
  nullable: boolean,
  text?: boolean,
];
type Reader = (runState: EvaluationState, row: SourceRow) => MysqlValue;

export function textArg(
  argExpr: unknown,
  state: CompileState,
  nullable = false
): ArgSpec {
  const decimals = getExprMysqlType(argExpr, state).scale;
  const { timeZone } = state.session;
  return [
    argExpr,
    (value) => convertString({ value, decimals, timeZone }),
    nullable,
    true,
  ];
}

export function countArg(argExpr: unknown): ArgSpec {
  return [
    argExpr,
    (value) => {
      const num = convertNum(value);
      return num === null ? null : Math.round(num);
    },
    false,
  ];
}

export function compileArgs(
  expr: FunctionExpr,
  state: CompileState,
  specs: ArgSpec[],
  compute: (values: MysqlValue[]) => MysqlValue
): GetValueResult {
  getExprMysqlType(expr, state);
  const byteMode = specs.some(
    ([argExpr, , , text]) =>
      text === true &&
      FAMILY_BY_MYSQL_TYPE[getExprMysqlType(argExpr, state).type] === 'binary'
  );
  const finish = byteMode ? finishByteMode(expr, state, compute) : compute;
  const statics: MysqlValue[] = [];
  const readers: Reader[] = [];
  let allStatic = true;
  let nullStatic = false;
  for (const [argExpr, baseConvert, nullable, text] of specs) {
    const convert =
      byteMode && text ? bytesAsLatin1(argExpr, state) : baseConvert;
    const arg = getValue(argExpr, state);
    if (arg.kind === 'static') {
      const value = convert(arg.value);
      nullStatic ||= value === null && !nullable;
      statics.push(value);
      readers.push(() => value);
    } else {
      allStatic = false;
      const { func } = arg;
      readers.push((runState, row) => convert(func(runState, row)));
    }
  }
  if (nullStatic) {
    return { kind: 'static', value: null };
  }
  if (allStatic) {
    try {
      return { kind: 'static', value: finish(statics) };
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
    func: (runState, row) => finish(readers.map((read) => read(runState, row))),
  };
}

function asciiHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const toBytes = bytesOf(expr.args.value[0], state);
  return compileArgs(
    expr,
    state,
    [[expr.args.value[0], (value) => toBytes(value), false]],
    ([bytes]) => (bytes === null ? null : ((bytes as Buffer)[0] ?? 0))
  );
}

function ordHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const arg = expr.args.value[0];
  const encoding =
    FAMILY_BY_MYSQL_TYPE[getExprMysqlType(arg, state).type] === 'binary'
      ? 'latin1'
      : textEncoding(getExprCollation(arg, state));
  return compileArgs(expr, state, [textArg(arg, state)], ([str]) => {
    if (str === null) {
      return null;
    }
    const [firstChar = ''] = Array.from(str as string);
    let value = 0;
    for (const byte of Buffer.from(firstChar, encoding)) {
      value = value * 256 + byte;
    }
    return value;
  });
}

function spaceHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  return compileArgs(expr, state, [countArg(expr.args.value[0])], ([count]) => {
    if (count === null) {
      return null;
    }
    const n = Math.max(count as number, 0);
    return 4 * n > MAX_PACKET_BYTES ? null : ' '.repeat(n);
  });
}

function concatWsHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2, Infinity);
  const specs = expr.args.value.map((arg, index) =>
    textArg(arg, state, index > 0)
  );
  return compileArgs(expr, state, specs, ([separator, ...parts]) => {
    if (separator === null) {
      return null;
    }
    return parts.filter((part) => part !== null).join(separator as string);
  });
}

function padHandler(
  expr: FunctionExpr,
  state: CompileState,
  placeLeft: boolean
): GetValueResult {
  assertArgCount(expr, 3);
  const specs = [
    textArg(expr.args.value[0], state),
    countArg(expr.args.value[1]),
    textArg(expr.args.value[2], state),
  ];
  return compileArgs(expr, state, specs, ([str, len, pad]) => {
    if (str === null || len === null || pad === null) {
      return null;
    }
    const text = str as string;
    const padText = pad as string;
    const target = len as number;
    if (target < 0 || target > MAX_STRING_BYTES) {
      return null;
    }
    if (padText.length === 0) {
      return '';
    }
    if (text.length >= target) {
      return text.substring(0, target);
    }
    const padLen = target - text.length;
    const fill =
      padText.repeat(Math.floor(padLen / padText.length)) +
      padText.substring(0, padLen % padText.length);
    return placeLeft ? fill + text : text + fill;
  });
}

function findCodePoints(
  haystack: string,
  needle: string,
  start: number,
  caseInsensitive: boolean
): number {
  function fold(ch: string): string {
    const folded = ch.toUpperCase();
    return caseInsensitive && Array.from(folded).length === 1 ? folded : ch;
  }
  const hay = Array.from(haystack, fold);
  const target = Array.from(needle, fold);
  for (let i = start - 1; i + target.length <= hay.length; i++) {
    if (target.every((ch, j) => ch === hay[i + j])) {
      return i + 1;
    }
  }
  return 0;
}

function locateHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2, 3);
  const caseInsensitive = isCaseInsensitive(
    getExprCollation(expr.args.value[1], state)
  );
  const specs = [
    textArg(expr.args.value[0], state),
    textArg(expr.args.value[1], state),
    ...(expr.args.value.length === 3 ? [countArg(expr.args.value[2])] : []),
  ];
  return compileArgs(expr, state, specs, ([substr, str, pos = 1]) => {
    if (substr === null || str === null || pos === null) {
      return null;
    }
    const start = pos as number;
    if (start < 1) {
      return 0;
    }
    return findCodePoints(
      str as string,
      substr as string,
      start,
      caseInsensitive
    );
  });
}

function instrHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 2);
  const caseInsensitive = isCaseInsensitive(
    getExprCollation(expr.args.value[0], state)
  );
  const specs = [
    textArg(expr.args.value[0], state),
    textArg(expr.args.value[1], state),
  ];
  return compileArgs(expr, state, specs, ([str, substr]) => {
    if (str === null || substr === null) {
      return null;
    }
    return findCodePoints(str as string, substr as string, 1, caseInsensitive);
  });
}

function strcmpHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2);
  const collation = getExprCollation(expr.args.value, state);
  const specs = [
    textArg(expr.args.value[0], state),
    textArg(expr.args.value[1], state),
  ];
  return compileArgs(expr, state, specs, ([str1, str2]) => {
    if (str1 === null || str2 === null) {
      return null;
    }
    return Math.sign(stringCompare(str1 as string, str2 as string, collation));
  });
}

function substringIndexHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 3);
  const specs = [
    textArg(expr.args.value[0], state),
    textArg(expr.args.value[1], state),
    countArg(expr.args.value[2]),
  ];
  return compileArgs(expr, state, specs, ([str, delim, count]) => {
    if (str === null || delim === null || count === null) {
      return null;
    }
    const delimText = delim as string;
    const n = count as number;
    if (n === 0 || delimText === '') {
      return '';
    }
    const parts = (str as string).split(delimText);
    return n > 0
      ? parts.slice(0, n).join(delimText)
      : parts.slice(n).join(delimText);
  });
}

function insertHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 4);
  const specs = [
    textArg(expr.args.value[0], state),
    countArg(expr.args.value[1]),
    countArg(expr.args.value[2]),
    textArg(expr.args.value[3], state),
  ];
  return compileArgs(expr, state, specs, ([str, pos, len, newStr]) => {
    if (str === null || pos === null || len === null || newStr === null) {
      return null;
    }
    const text = str as string;
    const start = (pos as number) - 1;
    const count = len as number;
    if (start < 0 || start >= text.length) {
      return text;
    }
    const suffix = count < 0 ? '' : text.substring(start + count);
    return text.substring(0, start) + (newStr as string) + suffix;
  });
}

export const StringBasicBFunctions: Record<string, FunctionHandler> = {
  ascii: asciiHandler,
  ord: ordHandler,
  space: spaceHandler,
  concat_ws: concatWsHandler,
  lpad: (expr, state) => padHandler(expr, state, true),
  rpad: (expr, state) => padHandler(expr, state, false),
  locate: locateHandler,
  position: locateHandler,
  instr: instrHandler,
  strcmp: strcmpHandler,
  substring_index: substringIndexHandler,
  insert: insertHandler,
};

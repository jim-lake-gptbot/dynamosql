import { createHash } from 'node:crypto';
import { userInfo } from 'node:os';

import { Parser } from 'node-sql-parser/build/mysql';

import { FAMILY_BY_MYSQL_TYPE, INTEGER_FAMILIES } from '@/constants/mysql_type';
import { SQLError } from '@/error';
import { assertArgCount, assertArgCountParse } from '@/lib/helpers/arg_count';
import { stringCompare } from '@/lib/helpers/collation';
import {
  convertBigInt,
  convertDate,
  convertDateTime,
  convertNum,
  convertTime,
  convertString,
  roundDecimalText,
} from '@/lib/helpers/sql_conversion';
import * as Lock from '@/lib/lock';
import type { SQLDateTime } from '@/lib/types/sql_datetime';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprCollation } from '../collation';
import { getExprMysqlType } from '../mysql_type';

import { getValue } from './get_value';

import type { EvaluationState, GetValueResult, RowFunc } from '../evaluate';
import type { CompileState, FunctionHandler } from './types';
import type {
  ColumnRefItem,
  Function as FunctionExpr,
} from 'node-sql-parser/build/mysql';

const DIGEST_LITERALS = new Set([
  'number',
  'single_quote_string',
  'double_quote_string',
  'string',
  'natural_string',
  'hex_string',
  'full_hex_string',
  'bit_string',
  'bool',
  'null',
  'date',
  'datetime',
  'time',
  'timestamp',
  'param',
]);
const g_digestParser = new Parser();

function digestNormalize(node: unknown): unknown {
  if (Array.isArray(node)) {
    return node.map(digestNormalize);
  }
  if (node === null || typeof node !== 'object') {
    return node;
  }
  const item = node as Record<string, unknown>;
  if (typeof item.type === 'string' && DIGEST_LITERALS.has(item.type)) {
    return { type: 'origin', value: '?' };
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(item)) {
    out[key] = digestNormalize(child);
  }
  const list = out.type === 'expr_list' ? out.value : null;
  if (Array.isArray(list) && list.length > 1) {
    out.value = [{ type: 'origin', value: '...' }];
  }
  if (
    out.type === 'values' &&
    Array.isArray(out.values) &&
    out.values.length > 1
  ) {
    out.values = [out.values[0], { type: 'origin', value: '/* , ... */' }];
  }
  return out;
}

function statementDigest(
  expr: FunctionExpr,
  state: CompileState,
  hash: boolean
): GetValueResult {
  assertArgCount(expr, 1);
  getExprMysqlType(expr, state);
  const arg = getValue(expr.args.value[0], state);
  const { timeZone } = state.session;
  function compute(value: MysqlValue): MysqlValue {
    const sql = convertString({ value, timeZone });
    if (sql === null) {
      return null;
    }
    try {
      const ast = g_digestParser.astify(sql, { database: 'MySQL' });
      if (Array.isArray(ast) && ast.length !== 1) {
        throw new Error('Expected a single statement');
      }
      const text = g_digestParser.sqlify(
        digestNormalize(ast) as Parameters<Parser['sqlify']>[0],
        { database: 'MySQL' }
      );
      return hash ? createHash('sha256').update(text).digest('hex') : text;
    } catch (e: unknown) {
      throw new SQLError({
        err: 'ER_PARSE_ERROR_IN_DIGEST_FN',
        args: [e instanceof Error ? e.message : String(e)],
      });
    }
  }
  if (arg.kind === 'static') {
    try {
      return { kind: 'static', value: compute(arg.value) };
    } catch (e: unknown) {
      if (!(e instanceof SQLError)) {
        throw e;
      }
      return {
        kind: 'row',
        func: () => {
          throw e;
        },
      };
    }
  }
  return {
    kind: 'row',
    func: (runState, row) => compute(arg.func(runState, row)),
  };
}

function databaseHandler(expr: FunctionExpr): GetValueResult {
  assertArgCountParse(expr, 0);
  return {
    kind: 'row',
    func: (runState) => runState.session.getCurrentDatabase(),
  };
}

function userHandler(expr: FunctionExpr): GetValueResult {
  assertArgCountParse(expr, 0);
  return { kind: 'static', value: `${userInfo().username}@localhost` };
}

function currentRoleHandler(expr: FunctionExpr): GetValueResult {
  assertArgCountParse(expr, 0);
  return { kind: 'static', value: 'NONE' };
}

function toUnsigned(input: MysqlValue | undefined): bigint | null {
  const rounded =
    typeof input === 'number'
      ? Math.sign(input) * Math.round(Math.abs(input))
      : input;
  return input === null
    ? null
    : BigInt.asUintN(64, convertBigInt(rounded) ?? 0n);
}

function lastInsertIdHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 0, 1);
  if (expr.args.value.length === 0) {
    return { kind: 'row', func: (runState) => runState.session.lastInsertId };
  }
  const arg = getValue(expr.args.value[0], state);
  if (arg.kind === 'static') {
    const value = toUnsigned(arg.value);
    return {
      kind: 'row',
      func: (runState) => {
        runState.session.setSessionVariable('LAST_INSERT_ID', value ?? 0n);
        return value;
      },
    };
  }
  const { func } = arg;
  return {
    kind: 'row',
    func: (runState, row) => {
      const value = toUnsigned(func(runState, row));
      runState.session.setSessionVariable('LAST_INSERT_ID', value ?? 0n);
      return value;
    },
  };
}

const NAME_CONST_LITERAL_TYPES = new Set([
  'single_quote_string',
  'double_quote_string',
  'hex_string',
  'full_hex_string',
  'bit_string',
  'number',
  'null',
]);

function nameConstHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2);
  const [name, value] = expr.args.value;
  if (!('type' in name) || !('type' in value)) {
    throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: ['NAME_CONST'] });
  }
  if (name.type === 'null') {
    throw new SQLError({ err: 'ER_RESERVED_SYNTAX', args: ['NAME_CONST'] });
  }
  if (
    !NAME_CONST_LITERAL_TYPES.has(name.type) ||
    !NAME_CONST_LITERAL_TYPES.has(value.type)
  ) {
    throw new SQLError({ err: 'ER_WRONG_ARGUMENTS', args: ['NAME_CONST'] });
  }
  return getValue(value, state);
}

function benchmarkHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2);
  const countArg = getValue(expr.args.value[0], state);
  const exprArg = getValue(expr.args.value[1], state);
  const countFunc =
    countArg.kind === 'static' ? () => countArg.value : countArg.func;
  const exprFunc =
    exprArg.kind === 'static' ? () => exprArg.value : exprArg.func;
  return {
    kind: 'row',
    func: (runState, row) => {
      const count = countFunc(runState, row);
      if (count === null) {
        return null;
      }
      const times = Math.round(convertNum(count) ?? 0);
      if (times < 0) {
        return null;
      }
      for (let i = 0; i < times; i++) {
        exprFunc(runState, row);
      }
      return 0n;
    },
  };
}

function versionHandler(expr: FunctionExpr): GetValueResult {
  assertArgCountParse(expr, 0);
  return { kind: 'static', value: '8.4.0-dynamosql' };
}

function connectionIdHandler(expr: FunctionExpr): GetValueResult {
  assertArgCountParse(expr, 0);
  return { kind: 'row', func: (runState) => runState.session.threadId };
}

function isnullHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  const arg = getValue(expr.args.value[0], state);
  if (arg.kind === 'static') {
    return { kind: 'static', value: arg.value === null ? 1 : 0 };
  }
  const { func } = arg;
  return {
    kind: 'row',
    func: (runState, row) => (func(runState, row) === null ? 1 : 0),
  };
}

function notHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const arg = getValue(expr.args.value[0], state);
  if (arg.kind === 'static') {
    const num = convertNum(arg.value);
    return { kind: 'static', value: num === null ? null : num ? 0 : 1 };
  }
  const { func } = arg;
  return {
    kind: 'row',
    func: (runState, row) => {
      const num = convertNum(func(runState, row));
      return num === null ? null : num ? 0 : 1;
    },
  };
}

function lockHandler(
  expr: FunctionExpr,
  state: CompileState,
  argCount: number,
  run: (
    session: EvaluationState['session'],
    args: MysqlValue[],
    signal: AbortSignal
  ) => Promise<MysqlValue>
): GetValueResult {
  assertArgCount(expr, argCount, argCount);
  const args = expr.args.value.map((arg) => getValue(arg, state));
  const readers: RowFunc[] = args.map((arg) =>
    arg.kind === 'static' ? () => arg.value : arg.func
  );
  return {
    kind: 'async',
    func: async (runState, row) => {
      const values = readers.map((read) => read(runState, row));
      return run(runState.session, values, runState.signal);
    },
  };
}

function getLockHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  return lockHandler(expr, state, 2, async (session, args, signal) => {
    const name = Lock.normalizeLockName(String(args[0]));
    const timeout = Number(args[1] ?? 0);
    const got = await Lock.acquire(
      session,
      name,
      timeout < 0 ? Infinity : timeout,
      signal
    );
    return got ? 1 : 0;
  });
}

function releaseLockHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  return lockHandler(expr, state, 1, async (session, args, signal) => {
    const name = Lock.normalizeLockName(String(args[0]));
    const released = await Lock.release(session, name, signal);
    return released === null ? null : released ? 1 : 0;
  });
}

function isFreeLockHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  return lockHandler(expr, state, 1, async (session, args, signal) => {
    const name = Lock.normalizeLockName(String(args[0]));
    return (await Lock.holder(session, name, signal)) === null ? 1 : 0;
  });
}

function isUsedLockHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  return lockHandler(expr, state, 1, async (session, args, signal) => {
    const name = Lock.normalizeLockName(String(args[0]));
    const owner = await Lock.holder(session, name, signal);
    return owner === null ? null : Number(owner.split('-').pop());
  });
}

function releaseAllLocksHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  return lockHandler(expr, state, 0, (session, _args, signal) =>
    Lock.releaseAll(session, signal)
  );
}

function greatestLeastHandler(
  expr: FunctionExpr,
  state: CompileState,
  pickGreater: boolean
): GetValueResult {
  assertArgCount(expr, 2, Infinity);
  const to = getExprMysqlType(expr, state);
  if (to.type === 'NULL') {
    return { kind: 'static', value: null };
  }
  const family = FAMILY_BY_MYSQL_TYPE[to.type];
  const argExprs = expr.args.value;
  const collation = getExprCollation(argExprs, state);
  const timeZone = state.session.timeZone;
  const decimals = to.type === 'DECIMAL' ? to.scale : undefined;

  const argFamilies = argExprs.map((arg) => {
    const info = getExprMysqlType(arg, state);
    return { info, family: FAMILY_BY_MYSQL_TYPE[info.type] };
  });
  const hasDateArg = argFamilies.some(
    ({ family: argFamily }) => argFamily === 'date' || argFamily === 'datetime'
  );
  const isStringResult =
    family === 'char' || family === 'varchar' || family === 'text';
  if (isStringResult && hasDateArg) {
    const formatAsDate = !argFamilies.some(
      ({ family: argFamily }) => argFamily === 'datetime'
    );
    const outputDecimals = to.scale ?? 0;
    const ownDecimals = argFamilies.map(({ info }) =>
      info.type === 'DECIMAL' ? info.scale : undefined
    );
    function pickTemporal(values: MysqlValue[]): MysqlValue {
      if (values.some((value) => value === null)) {
        return null;
      }
      let winner: {
        time: number;
        fraction: number;
        datetime: SQLDateTime | null;
      } | null = null;
      for (const value of values) {
        const datetime = convertDateTime({ value, timeZone });
        const time = datetime?.getTime() ?? -Infinity;
        const fraction = datetime?.getFraction() ?? 0;
        const less =
          winner !== null &&
          (time < winner.time ||
            (time === winner.time && fraction < winner.fraction));
        if (winner === null || less === !pickGreater) {
          winner = { time, fraction, datetime };
        }
      }
      if (winner?.datetime) {
        return formatAsDate
          ? convertString({
              value: convertDate({ value: winner.datetime, timeZone }),
              timeZone,
            })
          : convertString({
              value: winner.datetime,
              decimals: outputDecimals,
              timeZone,
            });
      }
      let best: string | null = null;
      for (const [index, value] of values.entries()) {
        const text =
          convertString({ value, decimals: ownDecimals[index], timeZone }) ??
          '';
        if (
          best === null ||
          stringCompare(text, best, collation) < 0 === !pickGreater
        ) {
          best = text;
        }
      }
      return best;
    }
    const temporalOperands = argExprs.map((arg) => getValue(arg, state));
    const temporalStatics = temporalOperands.flatMap((operand) =>
      operand.kind === 'static' ? [operand.value] : []
    );
    if (temporalStatics.length === temporalOperands.length) {
      return { kind: 'static', value: pickTemporal(temporalStatics) };
    }
    const temporalReaders: RowFunc[] = temporalOperands.map((operand) =>
      operand.kind === 'static' ? () => operand.value : operand.func
    );
    return {
      kind: 'row',
      func: (runState, row) =>
        pickTemporal(temporalReaders.map((read) => read(runState, row))),
    };
  }

  let convert: (value: MysqlValue) => MysqlValue;
  let better: (candidate: MysqlValue, best: MysqlValue) => boolean;
  if (isStringResult) {
    convert = (value) => convertString({ value, timeZone });
    better = (candidate, best) => {
      const cmp = stringCompare(candidate as string, best as string, collation);
      return pickGreater ? cmp >= 0 : cmp < 0;
    };
  } else if (family && INTEGER_FAMILIES.has(family)) {
    convert = (value) => convertBigInt(value);
    better = (candidate, best) =>
      pickGreater
        ? (candidate as bigint) > (best as bigint)
        : (candidate as bigint) < (best as bigint);
  } else if (family === 'decimal' || family === 'double') {
    convert = (value) => convertNum(value);
    better = (candidate, best) =>
      pickGreater
        ? (candidate as number) > (best as number)
        : (candidate as number) < (best as number);
  } else if (family === 'date' || family === 'datetime' || family === 'time') {
    const scale = to.scale;
    convert =
      family === 'date'
        ? (value) => convertDate({ value, timeZone })
        : family === 'time'
          ? (value) => convertTime({ value, decimals: scale, timeZone })
          : (value) => convertDateTime({ value, decimals: scale, timeZone });
    better = (candidate, best) => {
      const a = (candidate as { getTime(): number }).getTime();
      const b = (best as { getTime(): number }).getTime();
      return pickGreater ? a > b : a < b;
    };
  } else {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }

  const operands = argExprs.map((arg) => getValue(arg, state));
  function pick(values: MysqlValue[]): MysqlValue {
    let best: MysqlValue = null;
    for (const raw of values) {
      const value = convert(raw);
      if (value === null) {
        return null;
      }
      if (best === null || better(value, best)) {
        best = value;
      }
    }
    return decimals === undefined || best === null
      ? best
      : roundDecimalText(best as number, decimals);
  }

  const staticValues: MysqlValue[] = [];
  const rowReaders: { index: number; func: RowFunc }[] = [];
  for (const [index, operand] of operands.entries()) {
    if (operand.kind === 'static') {
      staticValues.push(operand.value);
    } else {
      staticValues.push(null);
      rowReaders.push({ index, func: operand.func });
    }
  }
  if (rowReaders.length === 0) {
    try {
      return { kind: 'static', value: pick(staticValues) };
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
      const current = [...staticValues];
      for (const { index, func } of rowReaders) {
        current[index] = func(runState, row);
      }
      return pick(current);
    },
  };
}

function anyValueHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  getExprMysqlType(expr, state);
  return getValue(expr.args.value[0], state);
}

export const MiscFunctions: Record<string, FunctionHandler> = {
  any_value: anyValueHandler,
  database: databaseHandler,
  schema: databaseHandler,
  isnull: isnullHandler,
  exists: (expr, state) => {
    assertArgCount(expr, 1);
    return getValue(expr.args.value[0], state);
  },
  default: (expr, state) => {
    assertArgCount(expr, 1);
    const [arg] = expr.args.value;
    const ref = arg as ColumnRefItem;
    const from = state.columnRefMap?.get(ref)?.from;
    const info = from ? state.tableInfoMap?.get(from) : undefined;
    const name = String(ref.column).toLowerCase();
    const column = info?.columns.find((col) => col.name_lc === name);
    if (!column) {
      throw new SQLError({ err: 'column_not_found', args: [name] });
    }
    if (column.defaultExpr !== undefined) {
      throw new SQLError({ err: 'ER_DEFAULT_AS_VAL_GENERATED' });
    }
    if (column.defaultNow) {
      return { kind: 'static', value: null };
    }
    if (column.defaultValue === undefined) {
      throw new SQLError({
        err: 'ER_NO_DEFAULT_FOR_FIELD',
        args: [column.name],
      });
    }
    return { kind: 'static', value: column.defaultValue };
  },
  not: notHandler,
  user: userHandler,
  current_user: userHandler,
  current_role: currentRoleHandler,
  benchmark: benchmarkHandler,
  name_const: nameConstHandler,
  last_insert_id: lastInsertIdHandler,
  row_count: (expr) => {
    assertArgCountParse(expr, 0);
    return { kind: 'row', func: (runState) => runState.session.rowCount };
  },
  statement_digest: (expr, state) => statementDigest(expr, state, true),
  statement_digest_text: (expr, state) => statementDigest(expr, state, false),
  session_user: userHandler,
  system_user: userHandler,
  version: versionHandler,
  connection_id: connectionIdHandler,
  get_lock: getLockHandler,
  release_lock: releaseLockHandler,
  is_free_lock: isFreeLockHandler,
  is_used_lock: isUsedLockHandler,
  release_all_locks: releaseAllLocksHandler,
  greatest: (expr, state) => greatestLeastHandler(expr, state, true),
  least: (expr, state) => greatestLeastHandler(expr, state, false),
};

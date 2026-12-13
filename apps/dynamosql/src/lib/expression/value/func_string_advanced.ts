import {
  FAMILY_BY_MYSQL_TYPE,
  INTEGER_FAMILIES,
} from '../../../constants/mysql_type';
import { SQLError } from '../../../error';
import { assertArgCount } from '../../helpers/arg_count';
import { stringCompare } from '../../helpers/collation';
import { convertNum, convertString } from '../../helpers/sql_conversion';
import { getExprCollation } from '../collation';
import { usingCollation } from '../collation/functions';
import { getExprMysqlType } from '../mysql_type';
import { getUsingCharset } from '../mysql_type/mysql_type_expression';

import { textEncoding } from './func_string_encoding';
import { getValue } from './get_value';
import { numericOperandValue } from './leaf_values';

import type { MysqlValue } from '../../types/value_type';
import type { GetValueResult, RowFunc } from '../evaluate';
import type {
  CompileState,
  FunctionHandler,
  SyncGetValueResult,
} from './types';
import type { Function as FunctionExpr } from 'node-sql-parser/build/mysql';

const INT64_MIN = -(2n ** 63n);
const UINT64_MAX = 2n ** 64n - 1n;
const MAX_FORMAT_DECIMALS = 30;

function clampBits(value: MysqlValue | undefined): bigint {
  const raw = convertNum(value) ?? 0;
  const rounded = Math.sign(raw) * Math.round(Math.abs(raw));
  const truncated = Math.trunc(raw);
  const num = typeof value === 'string' ? truncated : rounded;
  if (num >= 2 ** 64) {
    return UINT64_MAX;
  }
  if (num < -(2 ** 63)) {
    return INT64_MIN;
  }
  return BigInt(num);
}

function compileOperands(
  expr: FunctionExpr,
  state: CompileState,
  compute: (values: MysqlValue[]) => MysqlValue,
  readArg: (arg: unknown, state: CompileState) => SyncGetValueResult = getValue
): GetValueResult {
  getExprMysqlType(expr, state);
  const operands = (expr.args?.value ?? []).map((arg) => readArg(arg, state));
  const staticValues = operands.flatMap((operand) =>
    operand.kind === 'static' ? [operand.value] : []
  );
  if (staticValues.length === operands.length) {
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
  const readers = operands.map((operand): RowFunc => {
    if (operand.kind === 'static') {
      const { value } = operand;
      return () => value;
    }
    return operand.func;
  });
  return {
    kind: 'row',
    func: (runState, row) =>
      compute(readers.map((read) => read(runState, row))),
  };
}

function findInSetHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2);
  const collation = getExprCollation(expr.args.value, state);
  const { members, type } = getExprMysqlType(expr.args.value[1], state);
  return compileOperands(expr, state, ([search, list]) => {
    if (search === null || list === null) {
      return null;
    }
    const needle = String(search);
    if (type === 'SET' && members !== undefined) {
      const memberIndex = members.findIndex(
        (member) => stringCompare(needle, member, collation) === 0
      );
      const bits = String(list)
        .split(',')
        .filter((part) => part !== '')
        .reduce((set, part) => set + 2 ** members.indexOf(part), 0);
      return memberIndex >= 0 && Math.floor(bits / 2 ** memberIndex) % 2 === 1
        ? memberIndex + 1
        : 0;
    }
    const index = String(list)
      .split(',')
      .findIndex((item) => stringCompare(needle, item, collation) === 0);
    return index + 1;
  });
}

function makeSetHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2, Infinity);
  return compileOperands(expr, state, ([bitsValue, ...elements]) => {
    if (bitsValue === null) {
      return null;
    }
    const bits = BigInt.asUintN(64, clampBits(bitsValue));
    const parts: string[] = [];
    elements.forEach((element, index) => {
      if (element !== null && ((bits >> BigInt(index)) & 1n) === 1n) {
        parts.push(String(element));
      }
    });
    return parts.join(',');
  });
}

function exportSetHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 3, 5);
  return compileOperands(
    expr,
    state,
    ([bitsValue, onValue, offValue, separator = ',', bitCount = 64]) => {
      if (
        bitsValue === null ||
        onValue === null ||
        offValue === null ||
        separator === null ||
        bitCount === null
      ) {
        return null;
      }
      const bits = BigInt.asUintN(64, clampBits(bitsValue));
      const count = Math.round(convertNum(bitCount) ?? 0);
      const exported = count < 0 ? 64 : Math.min(count, 64);
      const parts: string[] = [];
      for (let i = 0; i < exported; i++) {
        const isSet = ((bits >> BigInt(i)) & 1n) === 1n;
        parts.push(String(isSet ? onValue : offValue));
      }
      return parts.join(String(separator));
    }
  );
}

function formatHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2, 3);
  if (expr.args.value.length === 3) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const numInfo = getExprMysqlType(expr.args.value[0], state);
  const numFamily = FAMILY_BY_MYSQL_TYPE[numInfo.type];
  const exact =
    numFamily === 'decimal' ||
    (numFamily !== undefined && INTEGER_FAMILIES.has(numFamily));
  const { timeZone } = state.session;
  return compileOperands(
    expr,
    state,
    ([numValue = null, decimalsValue = null]) => {
      if (numValue === null || decimalsValue === null) {
        return null;
      }
      const decimals = Math.min(
        MAX_FORMAT_DECIMALS,
        Math.max(0, Math.round(convertNum(decimalsValue) ?? 0))
      );
      const text = exact
        ? (convertString({ value: numValue, timeZone }) ?? '0')
        : String(convertNum(numValue) ?? 0);
      const match = /^(-?)(\d*)(?:\.(\d*))?(?:e([-+]?\d+))?$/i.exec(text);
      const exponent = Number(match?.[4] ?? 0);
      let digits = `${match?.[2] ?? '0'}${match?.[3] ?? ''}`;
      let pointAt = (match?.[2] ?? '0').length + exponent;
      if (pointAt < 0) {
        digits = '0'.repeat(-pointAt) + digits;
        pointAt = 0;
      }
      digits = digits.padEnd(pointAt + decimals + 1, '0');
      let units = BigInt(digits.slice(0, pointAt + decimals) || '0');
      const next = digits.charAt(pointAt + decimals);
      const rest = digits.slice(pointAt + decimals + 1);
      const roundUp = exact
        ? next >= '5'
        : next > '5' ||
          (next === '5' && (/[1-9]/.test(rest) || units % 2n === 1n));
      if (roundUp) {
        units += 1n;
      }
      const unitsText = units.toString().padStart(decimals + 1, '0');
      const integerPart = unitsText.slice(0, unitsText.length - decimals);
      const fraction = unitsText.slice(unitsText.length - decimals);
      const grouped = integerPart.replaceAll(/\B(?=(\d{3})+(?!\d))/g, ',');
      const sign = match?.[1] === '-' && units !== 0n ? '-' : '';
      return decimals === 0 ? sign + grouped : `${sign}${grouped}.${fraction}`;
    },
    (operand, operandState) =>
      numericOperandValue(operand, operandState, 'DOUBLE')
  );
}

function charHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1, Infinity);
  const args = expr.args.value;
  const usingCharset = getUsingCharset(args.at(-1));
  const encoding =
    usingCharset === '' ? null : textEncoding(usingCollation(usingCharset));
  const finish: (bytes: Buffer) => MysqlValue =
    encoding === null ? (bytes) => bytes : (bytes) => bytes.toString(encoding);
  return compileOperands(
    expr,
    state,
    (values) => {
      const parts: Buffer[] = [];
      for (const value of values) {
        if (value !== null) {
          const bytes = Buffer.alloc(4);
          bytes.writeUInt32BE(Number(BigInt.asUintN(32, clampBits(value))));
          const first = bytes.findIndex((byte) => byte !== 0);
          parts.push(first === -1 ? bytes.subarray(3) : bytes.subarray(first));
        }
      }
      return finish(Buffer.concat(parts));
    },
    numericOperandValue
  );
}

export const StringAdvancedFunctions: Record<string, FunctionHandler> = {
  find_in_set: findInSetHandler,
  make_set: makeSetHandler,
  export_set: exportSetHandler,
  format: formatHandler,
  char: charHandler,
};

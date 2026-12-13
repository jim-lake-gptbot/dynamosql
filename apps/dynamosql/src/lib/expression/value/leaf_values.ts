import { SQLError } from '../../../error';
import GlobalSettings from '../../../global_settings';
import {
  convertBigInt,
  NUMERIC_PREFIX,
  NUMERIC_STRING,
  numericConverter,
  roundDecimalText,
} from '../../helpers/sql_conversion';
import { toUserVariable } from '../../helpers/user_variable';
import { getExprCollation } from '../collation';
import { isStrictWrite, unescapeLiteral } from '../evaluate';
import { getExprMysqlType } from '../mysql_type';
import { isBinaryLiteral } from '../mysql_type/mysql_type_expression';

import { getValue } from './get_value';

import type { QueryColumnInfo } from '../../engine';
import type { MysqlValue } from '../../types/value_type';
import type { ExprArgument } from '../collation';
import type { GetValueResult } from '../evaluate';
import type { CompileState, SyncGetValueResult } from './types';
import type { Var } from 'node-sql-parser/build/mysql';

export interface AssignNode {
  left: Var;
  right: ExprArgument;
}

export interface LiteralNode {
  value: string;
}
export interface BoundValueNode {
  type: 'bound_value';
  value: MysqlValue;
  spec: QueryColumnInfo;
}

export function variableHandler(
  expr: Var,
  state: CompileState
): SyncGetValueResult {
  if (expr.prefix === '@' && expr.members.length === 0) {
    const { name } = expr;
    return {
      kind: 'row',
      func: (runState) => runState.session.getVariable(name)?.value ?? null,
    };
  }
  if (expr.prefix !== '@@') {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const scope = expr.members.length > 0 ? expr.name.toLowerCase() : '';
  const name = String(expr.members[0] ?? expr.name);
  try {
    const { session } = state;
    const value =
      scope === 'global'
        ? GlobalSettings.getGlobalVariable(name)
        : scope === 'session'
          ? session.getSessionVariable(name)
          : (session.getSessionVariable(name) ??
            GlobalSettings.getGlobalVariable(name));
    if (value === undefined) {
      throw new SQLError({ err: 'ER_UNKNOWN_SYSTEM_VARIABLE', args: [name] });
    }
    return { kind: 'static', value };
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

export function assignHandler(
  expr: AssignNode,
  state: CompileState
): SyncGetValueResult {
  const { left, right } = expr;
  if (left.prefix !== '@' || left.members.length > 0) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const { name } = left;
  const info = getExprMysqlType(right, state);
  const collation = getExprCollation(right, state);
  const operand = getValue(right, state);
  if (operand.kind === 'static') {
    const { value } = operand;
    return {
      kind: 'row',
      func: (runState) => {
        runState.session.setVariable(
          name,
          toUserVariable(value, info, collation, runState.session)
        );
        return value;
      },
    };
  }
  const { func } = operand;
  return {
    kind: 'row',
    func: (runState, row) => {
      const value = func(runState, row);
      runState.session.setVariable(
        name,
        toUserVariable(value, info, collation, runState.session)
      );
      return value;
    },
  };
}

export function hexLiteralHandler(expr: LiteralNode): GetValueResult {
  const digits = expr.value.length % 2 === 1 ? `0${expr.value}` : expr.value;
  return { kind: 'static', value: Buffer.from(digits, 'hex') };
}

export function binaryLiteralInteger(value: string, isBit: boolean): bigint {
  const prefix = isBit ? '0b' : '0x';
  return value === '' ? 0n : BigInt(`${prefix}${value}`);
}

export function numericOperandValue(
  expr: unknown,
  state: CompileState,
  typeName?: string
): SyncGetValueResult {
  if (!isBinaryLiteral(expr)) {
    const operand = getValue(expr, state);
    const { members, type: memberType } = getExprMysqlType(expr, state);
    if (members !== undefined) {
      const memberList: string[] = members;
      function toIndex(value: MysqlValue): MysqlValue {
        if (value === null) {
          return null;
        }
        if (memberType === 'SET') {
          return String(value)
            .split(',')
            .filter((part) => part !== '')
            .reduce((bits, part) => bits + 2 ** memberList.indexOf(part), 0);
        }
        return memberList.indexOf(String(value)) + 1;
      }
      if (operand.kind === 'static') {
        return { kind: 'static', value: toIndex(operand.value) };
      }
      const { func } = operand;
      return {
        kind: 'row',
        func: (runState, row) => toIndex(func(runState, row)),
      };
    }
    if (typeName === 'DECIMAL') {
      const type = (expr as { type?: string }).type;
      const operandKind =
        type === 'single_quote_string' || type === 'double_quote_string'
          ? 'literal'
          : type === 'column_ref'
            ? 'column'
            : 'computed';
      const failOnTruncation = isStrictWrite(state);
      function check(value: MysqlValue): void {
        if (
          !failOnTruncation ||
          typeof value !== 'string' ||
          NUMERIC_STRING.test(value)
        ) {
          return;
        }
        const hasPrefix = NUMERIC_PREFIX.test(value);
        if (hasPrefix && operandKind === 'computed') {
          return;
        }
        if (hasPrefix || operandKind === 'literal') {
          throw new SQLError({
            err: 'ER_TRUNCATED_WRONG_VALUE',
            args: ['DECIMAL', value],
          });
        }
        throw new SQLError({ err: 'ER_TRUNCATED_WRONG_VALUE_FOR_FIELD' });
      }
      if (operand.kind === 'static') {
        check(operand.value);
        return operand;
      }
      const { func } = operand;
      return {
        kind: 'row',
        func: (runState, row) => {
          const value = func(runState, row);
          check(value);
          return value;
        },
      };
    }
    if (typeName !== undefined && operand.kind === 'static') {
      numericConverter(isStrictWrite(state), typeName, true)(operand.value);
    }
    return operand;
  }
  const literal = expr as LiteralNode & { type: string };
  const isBit = literal.type === 'bit_string';
  return { kind: 'static', value: binaryLiteralInteger(literal.value, isBit) };
}

export function bitLiteralHandler(expr: LiteralNode): GetValueResult {
  const bytes = Math.ceil(expr.value.length / 8);
  const bits = expr.value.padStart(bytes * 8, '0');
  const value = Buffer.alloc(bytes);
  for (let index = 0; index < bytes; index++) {
    value[index] = parseInt(bits.slice(index * 8, index * 8 + 8), 2);
  }
  return { kind: 'static', value };
}

export function naturalStringHandler(expr: LiteralNode): GetValueResult {
  return { kind: 'static', value: unescapeLiteral(expr.value, "'") };
}

export function bitIntegerConverter(
  type: string,
  failOnTruncation = false
): (value: MysqlValue | undefined) => bigint | null {
  const checkTruncation = numericConverter(failOnTruncation, 'INTEGER', true);
  if (type === 'DOUBLE') {
    return (value) => {
      const num = checkTruncation(value);
      if (num === null) {
        return null;
      }
      const floor = Math.floor(num);
      const diff = num - floor;
      const rounded =
        diff > 0.5 || (diff === 0.5 && floor % 2 !== 0) ? floor + 1 : floor;
      if (rounded < -(2 ** 63)) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return rounded >= 2 ** 63
        ? 9223372036854775807n
        : BigInt.asUintN(64, BigInt(rounded));
    };
  }
  if (type === 'DECIMAL') {
    return (value) => {
      const num = checkTruncation(value);
      return num === null
        ? null
        : BigInt.asUintN(64, BigInt(roundDecimalText(num, 0)));
    };
  }
  return (value) => {
    checkTruncation(value);
    const num = convertBigInt(value);
    return num === null ? null : BigInt.asUintN(64, num);
  };
}

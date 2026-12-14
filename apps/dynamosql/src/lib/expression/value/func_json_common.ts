import {
  FAMILY_BY_MYSQL_TYPE,
  NUMERIC_FAMILIES,
  TEMPORAL_FAMILIES,
} from '@/constants/mysql_type';
import { SQLError } from '@/error';
import {
  convertBooleanValue,
  convertString,
} from '@/lib/helpers/sql_conversion';
import type { SQLJson } from '@/lib/types/sql_json';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprMysqlType } from '../mysql_type';

import { getValue } from './get_value';

import type { GetValueResult, RowFunc } from '../evaluate';
import type { MysqlTypeInfo } from '../mysql_type';
import type { CompileState } from './types';

export function compileJsonArgs(
  argExprs: unknown[],
  state: CompileState,
  build: (values: MysqlValue[]) => MysqlValue
): GetValueResult {
  const operands = argExprs.map((argExpr) => getValue(argExpr, state));
  const values = operands.map((operand) =>
    operand.kind === 'static' ? operand.value : null
  );
  if (operands.every((operand) => operand.kind === 'static')) {
    try {
      return { kind: 'static', value: build(values) };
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
  const readers: RowFunc[] = operands.map((operand) =>
    operand.kind === 'static' ? () => operand.value : operand.func
  );
  return {
    kind: 'row',
    func: (runState, row) => build(readers.map((read) => read(runState, row))),
  };
}

export function compileNode(
  info: MysqlTypeInfo,
  timeZone: string
): (value: MysqlValue | undefined) => unknown {
  if (info.type === 'NULL') {
    return () => null;
  }
  const family = FAMILY_BY_MYSQL_TYPE[info.type];
  if (family === undefined) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  if (family === 'json') {
    return (value) => (value === null ? null : (value as SQLJson).node);
  }
  if (family === 'bool' || info.isBoolean) {
    return (value) =>
      value === null ? null : convertBooleanValue(value) === 1;
  }
  if (NUMERIC_FAMILIES.has(family)) {
    return (value) => (value === null ? null : Number(value));
  }
  if (TEMPORAL_FAMILIES.has(family)) {
    const decimals = family === 'date' ? undefined : 6;
    return (value) =>
      value === null
        ? null
        : (convertString({ value: value ?? null, decimals, timeZone }) ?? '');
  }
  if (family === 'binary') {
    return (value) =>
      value === null
        ? null
        : `base64:type15:${Buffer.from(value as Buffer | string).toString('base64')}`;
  }
  return (value) => (value === null ? null : String(value));
}

export function compileNodeConverters(
  argExprs: unknown[],
  state: CompileState,
  start: number
): ((value: MysqlValue | undefined) => unknown)[] {
  const converters: ((value: MysqlValue | undefined) => unknown)[] = [];
  for (let index = start; index < argExprs.length; index += 2) {
    const info = getExprMysqlType(argExprs[index], state);
    converters.push(compileNode(info, state.session.timeZone));
  }
  return converters;
}

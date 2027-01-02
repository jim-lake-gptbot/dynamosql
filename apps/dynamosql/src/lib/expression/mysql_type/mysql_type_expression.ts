import { COLLATIONS } from '@/constants/mysql';
import {
  DEFAULT_DECIMAL_PRECISION,
  FAMILY_BY_MYSQL_TYPE,
  INTEGER_COLUMN_LENGTH,
  MAX_DECIMAL_PRECISION,
  MAX_DECIMAL_SCALE,
  MAX_JSON_BYTES,
  MAX_LONGBLOB_BYTES,
  TEMPORAL_TEXT_CHARS,
} from '@/constants/mysql_type';
import { SYSTEM_VARIABLE_TYPES } from '@/constants/system_variables';
import { SQLError } from '@/error';
import type { QueryColumnInfo } from '@/lib/engine';
import { getFunctionName, isSelectSubquery } from '@/lib/helpers/ast_helper';
import { normalizeFloat } from '@/lib/helpers/column_type_helper';
import { integerDigits, integerInfo } from '@/lib/helpers/merge_types';
import { getDecimals } from '@/lib/helpers/sql_conversion';
import type { MysqlType } from '@/lib/types/value_type';

import {
  COERCIBILITY,
  getExprCoercibility,
  getExprCollation,
} from '../collation';

import { aggregateRules, functionRules } from './functions';

import type { ExprArgument } from '../collation';
import type { EvaluationState } from '../evaluate';
import type { BoundValueNode } from '../value/leaf_values';
import type {
  AggrFunc,
  Binary,
  Case,
  Cast,
  ColumnRef,
  ExtractFunc,
  Function as FunctionExpr,
  Interval,
  Var,
} from 'node-sql-parser/build/mysql';

const SUB_DAY_UNITS: ReadonlySet<string> = new Set([
  'microsecond',
  'second',
  'minute',
  'hour',
]);

const TEMPORAL_TYPES: ReadonlySet<MysqlType> = new Set<MysqlType>([
  'DATE',
  'DATETIME',
  'TIMESTAMP',
  'TIME',
]);

const ARITHMETIC_OPERATORS: ReadonlySet<string> = new Set([
  '+',
  '-',
  '*',
  '/',
  '%',
  'MOD',
]);

const SIGNED_BIGINT_MIN = BigInt('-9223372036854775808');

const SIGNED_BIGINT_MAX = BigInt('9223372036854775807');

const BITWISE_OPERATORS: ReadonlySet<string> = new Set([
  '&',
  '|',
  '^',
  '<<',
  '>>',
]);

const WINDOW_PROMOTION: Partial<Record<MysqlType, MysqlType>> = {
  TINYINT: 'INT',
  SMALLINT: 'INT',
  MEDIUMINT: 'INT',
  INT: 'BIGINT',
  BIGINT: 'BIGINT',
};

export function getUsingCharset(value: unknown): string {
  const suffix = (value as { suffix?: unknown } | undefined)?.suffix;
  return typeof suffix === 'string'
    ? suffix.replace(/^USING /i, '').toUpperCase()
    : '';
}

function integerLiteralLength(text: string): number {
  const unsigned = text.replace(/^[-+]/, '');
  const digits = unsigned.length;
  const value = BigInt(text.startsWith('-') ? text : unsigned);
  return value >= SIGNED_BIGINT_MIN && value <= SIGNED_BIGINT_MAX
    ? digits + 1
    : digits;
}

function isOversizedBigintLiteral(expr: unknown): boolean {
  const literal = expr as { type?: string; value?: unknown };
  return (
    literal.type === 'bigint' &&
    BigInt(String(literal.value)) > SIGNED_BIGINT_MAX
  );
}

const STRING_TYPES: ReadonlySet<MysqlType> = new Set<MysqlType>([
  'CHAR',
  'VARCHAR',
  'VARBINARY',
  'TINYTEXT',
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'JSON',
  'ENUM',
  'SET',
  'DATE',
  'DATETIME',
  'TIME',
]);

const BINARY_STRING_TYPES: Partial<Record<MysqlType, MysqlType>> = {
  CHAR: 'VARBINARY',
  VARCHAR: 'VARBINARY',
  TINYTEXT: 'TINYBLOB',
  TEXT: 'BLOB',
  MEDIUMTEXT: 'MEDIUMBLOB',
  LONGTEXT: 'LONGBLOB',
};

export interface MysqlTypeInfo {
  type: MysqlType;
  length?: number;
  precision?: number;
  scale?: number;
  unsigned?: boolean;
  members?: string[];
  nullable?: boolean;
  isBoolean?: boolean;
  wireType?: MysqlType;
  derivedNull?: boolean;
}

export interface CastTarget {
  dataType: string;
  length?: number;
  scale?: number;
}

const EXTRACT_LENGTH: Record<string, number> = {
  microsecond: 7,
  second: 3,
  minute: 3,
  hour: 4,
  day: 3,
  week: 3,
  month: 3,
  quarter: 2,
  year: 5,
  second_microsecond: 9,
  minute_microsecond: 11,
  minute_second: 5,
  hour_microsecond: 14,
  hour_second: 8,
  hour_minute: 6,
  day_second: 13,
  day_minute: 11,
  day_hour: 9,
  year_month: 7,
};

export function getExprMysqlType(
  expr: unknown,
  state: EvaluationState
): MysqlTypeInfo {
  const info = _exprMysqlType(expr, state);
  if (!info) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const collate = (expr as { collate?: unknown } | null)?.collate;
  const charInfo: MysqlTypeInfo =
    collate &&
    !['char', 'varchar', 'text'].includes(FAMILY_BY_MYSQL_TYPE[info.type] ?? '')
      ? charInfoOf(info)
      : info;
  const binaryType = BINARY_STRING_TYPES[charInfo.type];
  const isBinaryResult =
    binaryType !== undefined &&
    (expr as { type?: string } | null)?.type === 'function' &&
    getExprCollation(expr as ExprArgument, state) === COLLATIONS.BINARY &&
    getExprCoercibility(expr as ExprArgument, state) !== COERCIBILITY.NUMERIC;
  const typed: MysqlTypeInfo = isBinaryResult
    ? { ...charInfo, type: binaryType }
    : charInfo;
  return {
    ...typed,
    unsigned: typed.type === 'YEAR' ? true : typed.unsigned,
    nullable: _exprNullable(expr, state),
    isBoolean: _isBooleanExpr(expr),
  };
}

const BOOLEAN_FUNCTIONS: ReadonlySet<string> = new Set([
  'isnull',
  'exists',
  'json_valid',
  'json_contains',
  'json_contains_path',
  'json_overlaps',
  'json_schema_valid',
  'strcmp',
  'is_uuid',
  'is_ipv4',
  'is_ipv6',
  'is_ipv4_compat',
  'is_ipv4_mapped',
]);

function _isBooleanExpr(expr: unknown): boolean {
  if (typeof expr !== 'object' || expr === null || !('type' in expr)) {
    return false;
  }
  switch (expr.type) {
    case 'bool':
      return true;
    case 'binary_expr': {
      const operator = String((expr as Binary).operator).toUpperCase();
      return BOOLEAN_OPERATORS.has(operator) || operator === 'IS';
    }
    case 'unary_expr': {
      const operator = String((expr as { operator?: string }).operator);
      return (
        ['NOT', 'NOT EXISTS'].includes(operator.toUpperCase()) ||
        operator === '!'
      );
    }
    case 'function':
      return BOOLEAN_FUNCTIONS.has(
        getFunctionName((expr as FunctionExpr).name).toLowerCase()
      );
    default:
      return false;
  }
}

const PROPAGATING_FUNCTIONS: ReadonlySet<string> = new Set([
  'abs',
  'ceil',
  'ceiling',
  'floor',
  'sign',
  'round',
  'degrees',
  'radians',
  'length',
  'char_length',
  'character_length',
  'octet_length',
  'ascii',
  'ord',
  'instr',
  'regexp_like',
  'regexp_instr',
  'locate',
  'position',
  'strcmp',
  'greatest',
  'least',
  'json_overlaps',
  'json_storage_free',
  'json_schema_valid',
  'unix_timestamp',
  'pi',
  'rand',
  'make_set',
  'period_add',
  'period_diff',
  'bit_count',
  'bit_length',
  'crc32',
  'find_in_set',
  'from_days',
  'truncate',
  'last_insert_id',
]);

const NEVER_NULL_FUNCTIONS: ReadonlySet<string> = new Set([
  'isnull',
  'coercibility',
  'version',
  'connection_id',
  'now',
  'current_timestamp',
  'localtime',
  'localtimestamp',
  'sysdate',
  'curdate',
  'current_date',
  'curtime',
  'current_time',
  'utc_time',
  'utc_timestamp',
  'utc_date',
  'release_all_locks',
  'sleep',
  'row_number',
  'rank',
  'dense_rank',
  'percent_rank',
  'cume_dist',
  'ntile',
  'uuid_short',
  'row_count',
  'field',
  'interval',
]);

const PROPAGATING_OPERATORS: ReadonlySet<string> = new Set([
  '=',
  '<>',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  'LIKE',
  'NOT LIKE',
  'REGEXP',
  'RLIKE',
  'NOT REGEXP',
  'NOT RLIKE',
  'IN',
  'NOT IN',
  'AND',
  'OR',
  'XOR',
  'MEMBER OF',
  '+',
  '-',
  '*',
  '&',
  '|',
  '^',
  '<<',
  '>>',
  '&&',
  '||',
]);

const NUMERIC_CAST_TARGETS: ReadonlySet<string> = new Set([
  'SIGNED',
  'UNSIGNED',
  'DECIMAL',
  'DOUBLE',
  'FLOAT',
  'REAL',
]);

function _exprNullable(expr: unknown, state: EvaluationState): boolean {
  if (typeof expr !== 'object' || expr === null || !('type' in expr)) {
    return true;
  }
  function anyNullable(list: unknown[]): boolean {
    return list.some((item) => _exprNullable(item, state));
  }
  const node = expr as {
    type: string;
    operator?: string;
    left?: unknown;
    right?: unknown;
    expr?: unknown;
    value?: unknown[];
    args?: unknown;
    name?: unknown;
    target?: { dataType?: string }[];
    collate?: unknown;
  };
  if (node.collate && state.session.strictMode) {
    return true;
  }
  switch (node.type) {
    case 'number':
    case 'bigint':
    case 'single_quote_string':
    case 'double_quote_string':
    case 'bool':
    case 'hex_string':
    case 'full_hex_string':
    case 'bit_string':
    case 'date':
    case 'time':
    case 'timestamp':
      return false;
    case 'bound_value':
      return (expr as BoundValueNode).spec.nullable !== false;
    case 'column_ref': {
      if (state.isImplicitGroup) {
        return true;
      }
      const ref = state.columnRefMap?.get(expr as ColumnRef);
      const from = ref?.from;
      const info = from ? state.tableInfoMap?.get(from) : undefined;
      const name = String((expr as ColumnRef).column).toLowerCase();
      const column = info?.columns.find((col) => col.name_lc === name);
      const isOuterSide =
        from !== undefined && state.nullableFroms?.has(from) === true;
      return isOuterSide || column?.nullable !== false;
    }
    case 'expr_list':
      return anyNullable(node.value ?? []);
    case 'binary_expr': {
      const operator = String(node.operator).toUpperCase();
      if (['IS', 'IS NOT', '<=>'].includes(operator)) {
        return false;
      }
      if (isIntervalExpr(node.right) || !PROPAGATING_OPERATORS.has(operator)) {
        return true;
      }
      return anyNullable([node.left, node.right]);
    }
    case 'unary_expr':
      return _exprNullable(node.expr, state);
    case 'cast': {
      const target = node.target?.[0]?.dataType?.toUpperCase() ?? '';
      return !NUMERIC_CAST_TARGETS.has(target) || anyNullable([node.expr]);
    }
    case 'case': {
      const branches = (expr as Case).args;
      return (
        !branches.some((arg) => arg.type === 'else') ||
        anyNullable(branches.map((arg) => arg.result))
      );
    }
    case 'aggr_func':
      return String(node.name).toUpperCase() !== 'COUNT';
    case 'function': {
      const name = getFunctionName(node.name as FunctionExpr['name']);
      const args = (node.args as { value?: unknown[] } | undefined)?.value;
      const list = args ?? [];
      switch (name.toLowerCase()) {
        case 'if':
          return anyNullable(list.slice(1));
        case 'ifnull':
        case 'coalesce':
          return !list.some((arg) => !_exprNullable(arg, state));
        case 'lag':
        case 'lead':
          return list.length < 3 || anyNullable([list[0], list[2]]);
        default:
          if (NEVER_NULL_FUNCTIONS.has(name.toLowerCase())) {
            return false;
          }
          return (
            !PROPAGATING_FUNCTIONS.has(name.toLowerCase()) || anyNullable(list)
          );
      }
    }
    default:
      return true;
  }
}

function _exprMysqlType(
  expr: unknown,
  state: EvaluationState
): MysqlTypeInfo | null {
  if (isSelectSubquery(expr)) {
    return state.subqueryValues?.get(expr)?.type ?? null;
  }
  if (typeof expr !== 'object' || expr === null || !('type' in expr)) {
    return null;
  }
  switch (expr.type) {
    case 'bound_value':
      return _specMysqlType((expr as BoundValueNode).spec, undefined);
    case 'column_ref':
      return _columnRefMysqlType(expr as ColumnRef, state);
    case 'number': {
      const text = 'value' in expr ? String(expr.value) : '';
      const [int_part = '', frac = ''] = text.replace(/^[-+]/, '').split('.');
      if (/e/i.test(text)) {
        return { type: 'DOUBLE' };
      }
      if (text.includes('.')) {
        return {
          type: 'DECIMAL',
          precision: Math.max(1, int_part.length) + frac.length,
          scale: frac.length,
        };
      }
      const literal = integerInfo(integerLiteralLength(text), undefined, true);
      return { ...literal, precision: int_part.length, scale: 0 };
    }
    case 'bigint': {
      const length = integerLiteralLength(
        'value' in expr ? String(expr.value) : ''
      );
      return isOversizedBigintLiteral(expr)
        ? { type: 'BIGINT', length, unsigned: true }
        : { type: 'BIGINT', length };
    }
    case 'bool':
      return integerInfo(1);
    case 'single_quote_string':
    case 'double_quote_string':
      return {
        type: 'VARCHAR',
        length:
          'value' in expr
            ? Array.from(String(expr.value)).length * 4
            : undefined,
      };
    case 'binary_expr':
      return _binaryMysqlType(expr as Binary, state);
    case 'extract': {
      const length =
        EXTRACT_LENGTH[(expr as ExtractFunc).args.field.toLowerCase()];
      return integerInfo(length);
    }
    case 'unary_expr': {
      const { operator, expr: operand } = expr as {
        operator?: string;
        expr?: unknown;
      };
      if (operator === 'NOT' || operator === '!' || operator === 'NOT EXISTS') {
        return integerInfo(1);
      }
      if (operator === '~') {
        return { type: 'BIGINT', length: 21, unsigned: true };
      }
      if (operator === 'BINARY') {
        return {
          type: 'VARBINARY',
          length: getExprMysqlType(operand, state).length ?? 0,
        };
      }
      const info = getExprMysqlType(operand, state);
      if (operator !== '-') {
        return info;
      }
      if (info.type === 'NULL' || TEMPORAL_TYPES.has(info.type)) {
        return { type: 'DOUBLE' };
      }
      if (isBinaryLiteral(operand)) {
        return { type: 'DOUBLE' };
      }
      if (STRING_TYPES.has(info.type) || info.type === 'FLOAT') {
        return { type: 'DOUBLE' };
      }
      if (info.type in INTEGER_COLUMN_LENGTH) {
        return integerInfo(info.length);
      }
      return info;
    }
    case 'null':
      return { type: 'NULL' };
    case 'interval':
      return { type: 'INTERVAL' };
    case 'date':
      return { type: 'DATE' };
    case 'time':
      return targetMysqlType({
        dataType: 'TIME',
        length: getDecimals('value' in expr ? String(expr.value) : '', 6),
      });
    case 'timestamp':
      return targetMysqlType({
        dataType: 'DATETIME',
        length: getDecimals('value' in expr ? String(expr.value) : '', 6),
      });
    case 'natural_string':
      return {
        type: 'VARCHAR',
        length:
          'value' in expr
            ? Array.from(String(expr.value)).length * 4
            : undefined,
      };
    case 'hex_string':
    case 'full_hex_string':
    case 'bit_string': {
      const digits = String((expr as { value?: unknown }).value ?? '').length;
      const bytes = Math.ceil(digits / (expr.type === 'bit_string' ? 8 : 2));
      return { type: 'VARBINARY', length: bytes };
    }
    case 'var': {
      const { prefix, members, name } = expr as Var;
      if (prefix === '@' && members.length === 0) {
        const value = state.session.getVariable(name);
        if (!value) {
          return { type: 'VARCHAR', length: 16383 * 4 };
        }
        switch (value.mysqlType) {
          case 'BIGINT':
            return { type: 'BIGINT', length: 21 };
          case 'DECIMAL':
            return { type: 'DECIMAL', precision: 65, scale: 30 };
          case 'LONGBLOB':
            return { type: 'LONGBLOB', length: 16777215 };
          case 'MEDIUMTEXT':
            return {
              type: 'LONGTEXT',
              length: 67108860,
              wireType: 'MEDIUMTEXT',
            };
          case 'LONGTEXT':
            return { type: 'LONGTEXT', length: 67108860 };
          default:
            return { type: value.mysqlType };
        }
      }
      if (prefix !== '@@') {
        return null;
      }
      const varName = String(members[0] ?? name).toUpperCase();
      if (!(varName in SYSTEM_VARIABLE_TYPES)) {
        throw new SQLError({
          err: 'ER_UNKNOWN_SYSTEM_VARIABLE',
          args: [String(members[0] ?? name)],
        });
      }
      const declared =
        SYSTEM_VARIABLE_TYPES[varName as keyof typeof SYSTEM_VARIABLE_TYPES];
      if (declared === 'DOUBLE') {
        return { type: 'DOUBLE' };
      }
      return declared === 'BIGINT'
        ? { type: 'BIGINT', length: 21, unsigned: true }
        : {
            type: 'TEXT',
            length: SYSTEM_VARIABLE_TEXT_BYTES,
            wireType: 'VARCHAR',
          };
    }
    case 'case': {
      const results = (expr as Case).args
        .map((arg) => arg.result)
        .filter((result) => !isNullLiteral(result));
      if (results.length === 0) {
        return { type: 'NULL' };
      }
      if (results.every(isOversizedBigintLiteral)) {
        return { type: 'BIGINT' };
      }
      if (results.some(isOversizedBigintLiteral)) {
        return { type: 'DECIMAL' };
      }
      return functionRules.coalesce?.(results, state) ?? null;
    }
    case 'assign': {
      const right = (expr as { right?: unknown }).right;
      return isNullLiteral(right)
        ? { type: 'VARBINARY', length: 0 }
        : getExprMysqlType(right, state);
    }
    case 'cast': {
      const cast = expr as Cast;
      const target = cast.target[0] as CastTarget | undefined;
      if (
        target?.dataType.toUpperCase() === 'BINARY' &&
        target.length === undefined
      ) {
        const operandLength = getExprMysqlType(cast.expr, state).length;
        return { type: 'VARBINARY', length: operandLength ?? 0 };
      }
      if (target?.dataType.toUpperCase() !== 'CHAR') {
        return targetMysqlType(target);
      }
      if (target.length !== undefined) {
        return { type: 'VARCHAR', length: target.length * 4 };
      }
      return charInfoOf(getExprMysqlType(cast.expr, state));
    }
    case 'function': {
      const fn = expr as FunctionExpr & { returning?: CastTarget };
      const name = getFunctionName(fn.name).toLowerCase();
      if (name === 'convert' && fn.args?.value?.length === 2) {
        const [value, datatype] = fn.args.value;
        return _exprMysqlType(
          { type: 'cast', expr: value, target: [datatype] },
          state
        );
      }
      if (name === 'convert' && fn.args?.value?.length === 1) {
        const [value] = fn.args.value;
        const charset = getUsingCharset(value);
        if (charset === 'BINARY') {
          const operandLength = getExprMysqlType(value, state).length;
          return { type: 'VARBINARY', length: operandLength ?? 0 };
        }
        return { type: 'VARCHAR' };
      }
      const rule = functionRules[name];
      return rule ? rule(fn.args?.value ?? [], state, fn.returning) : null;
    }
    case 'aggr_func': {
      const aggr = expr as AggrFunc;
      const name = getFunctionName(aggr.name).toLowerCase();
      const info = aggregateRules[name]?.([aggr.args.expr], state) ?? null;
      const isWindowMinMax = aggr.over && (name === 'min' || name === 'max');
      const isLiteralArg =
        (aggr.args.expr as { type?: string }).type === 'number';
      const promoted =
        isWindowMinMax && info ? WINDOW_PROMOTION[info.type] : undefined;
      if (!info || !promoted) {
        return info;
      }
      return { type: isLiteralArg ? 'INT' : promoted, length: info.length };
    }
    default:
      return null;
  }
}

function _divStringLength(info: MysqlTypeInfo): number | undefined {
  if (info.length === undefined) {
    return undefined;
  }
  if (
    [
      'VARBINARY',
      'BINARY',
      'TINYBLOB',
      'BLOB',
      'MEDIUMBLOB',
      'LONGBLOB',
    ].includes(info.type)
  ) {
    return info.length;
  }
  return [
    'CHAR',
    'VARCHAR',
    'TINYTEXT',
    'TEXT',
    'MEDIUMTEXT',
    'LONGTEXT',
  ].includes(info.type)
    ? Math.round(info.length / 4)
    : undefined;
}

function _binaryMysqlType(
  expr: Binary,
  state: EvaluationState
): MysqlTypeInfo | null {
  const op = expr.operator.toUpperCase();
  if (op === '->') {
    return { type: 'JSON', length: MAX_JSON_BYTES };
  }
  if (op === '->>') {
    return { type: 'LONGTEXT', length: MAX_LONGBLOB_BYTES };
  }
  if (BOOLEAN_OPERATORS.has(op) || op === 'IS') {
    return integerInfo(1);
  }
  const rawLeft = getExprMysqlType(expr.left, state);
  const rawRight = getExprMysqlType(expr.right, state);
  if (BITWISE_OPERATORS.has(op)) {
    return { type: 'BIGINT', length: 21, unsigned: true };
  }
  if (!ARITHMETIC_OPERATORS.has(op)) {
    const leftInfo =
      rawLeft.type === 'NULL' ? { ...rawLeft, length: 0 } : rawLeft;
    const rightInfo =
      rawRight.type === 'NULL' ? { ...rawRight, length: 0 } : rawRight;
    const left = binaryLiteralAsNumber(expr.left, leftInfo);
    const right = binaryLiteralAsNumber(expr.right, rightInfo);
    const unsigned = left.unsigned === true || right.unsigned === true;
    if (op !== 'DIV') {
      return integerInfo(_integerOperatorLength(op, left, right), unsigned);
    }
    if (left.type === 'DOUBLE' || right.type === 'DOUBLE') {
      return integerInfo(unsigned ? 21 : 22, unsigned);
    }
    const dividendDigits =
      left.type === 'NULL'
        ? 0
        : left.type === 'DECIMAL'
          ? left.precision === undefined
            ? undefined
            : left.precision - (left.scale ?? 0)
          : (_divStringLength(left) ?? integerDigits(left));
    const divisorScale =
      right.type === 'DECIMAL'
        ? (right.scale ?? 0)
        : (_divStringLength(right) ?? 0);
    const sum =
      dividendDigits === undefined
        ? undefined
        : dividendDigits + divisorScale + (unsigned ? 0 : 1);
    const length =
      sum === undefined ? undefined : Math.min(sum, unsigned ? 21 : 22);
    return integerInfo(length, unsigned);
  }
  if (isIntervalExpr(expr.right)) {
    return intervalArithmeticType(expr.right, rawLeft, state);
  }
  if (op === '+' && isIntervalExpr(expr.left)) {
    return intervalArithmeticType(expr.left, rawRight, state);
  }
  if (
    rawLeft.derivedNull ||
    rawRight.derivedNull ||
    isNullLiteral(expr.left) ||
    isNullLiteral(expr.right)
  ) {
    return { type: 'DOUBLE' };
  }
  const left = binaryLiteralAsNumber(expr.left, rawLeft);
  const right = binaryLiteralAsNumber(expr.right, rawRight);
  const types = [left.type, right.type];
  if (
    types.some((t) => STRING_TYPES.has(t)) ||
    types.includes('DOUBLE') ||
    types.includes('FLOAT')
  ) {
    return { type: 'DOUBLE' };
  }
  if (
    (op === '%' || op === 'MOD') &&
    !isBinaryLiteral(expr.left) &&
    !isBinaryLiteral(expr.right)
  ) {
    return functionRules.mod?.([expr.left, expr.right], state) ?? null;
  }
  const lp = integerDigits(left);
  const rp = integerDigits(right);
  if (op === '/') {
    const increment = state.session.divPrecisionIncrement;
    const ls = left.scale ?? 0;
    return {
      type: 'DECIMAL',
      precision:
        lp === undefined
          ? undefined
          : Math.min(
              MAX_DECIMAL_PRECISION,
              lp + increment + (right.scale ?? 0)
            ),
      scale: Math.min(MAX_DECIMAL_SCALE, ls + increment),
    };
  }
  if (types.includes('DECIMAL')) {
    const ls = left.scale ?? 0;
    const rs = right.scale ?? 0;
    const precision =
      lp === undefined || rp === undefined
        ? undefined
        : op === '*'
          ? Math.min(MAX_DECIMAL_PRECISION, lp + rp)
          : Math.max(lp - ls, rp - rs) + Math.max(ls, rs) + 1;
    return {
      type: 'DECIMAL',
      precision,
      scale: op === '*' ? Math.min(MAX_DECIMAL_SCALE, ls + rs) : Math.max(ls, rs),
    };
  }
  const isUnsigned =
    left.unsigned === true ||
    (op !== '%' && op !== 'MOD' && right.unsigned === true);
  return integerInfo(
    _integerOperatorLength(op, left, right),
    isUnsigned ? true : undefined
  );
}

export function isBinaryLiteral(expr: unknown): boolean {
  const type = (expr as { type?: string } | undefined)?.type;
  return (
    type === 'hex_string' || type === 'full_hex_string' || type === 'bit_string'
  );
}

export function binaryLiteralAsNumber(
  expr: unknown,
  info: MysqlTypeInfo
): MysqlTypeInfo {
  if (!isBinaryLiteral(expr)) {
    return _temporalAsNumber(info);
  }
  const literal = expr as { type: string; value?: unknown };
  const text = String(literal.value ?? '');
  const isBit = literal.type === 'bit_string';
  const maxValue = isBit
    ? (BigInt(1) << BigInt(8 * Math.ceil(text.length / 8))) - BigInt(1)
    : (BigInt(1) << BigInt(8 * Math.ceil(text.length / 2))) - BigInt(1);
  const digits = maxValue.toString().length;
  return integerInfo(digits, isBit ? undefined : true);
}

function _temporalAsNumber(info: MysqlTypeInfo): MysqlTypeInfo {
  const fsp = info.scale ?? 0;
  switch (info.type) {
    case 'DATE':
      return { type: 'INT', length: 9 };
    case 'DATETIME':
    case 'TIMESTAMP':
      return fsp > 0
        ? { type: 'DECIMAL', precision: 14 + fsp, scale: fsp }
        : { type: 'BIGINT', length: 15 };
    case 'TIME':
      return fsp > 0
        ? { type: 'DECIMAL', precision: 7 + fsp, scale: fsp }
        : { type: 'INT', length: 8 };
    default:
      return info;
  }
}

function _integerOperatorLength(
  op: string,
  left: MysqlTypeInfo,
  right: MysqlTypeInfo
): number | undefined {
  if (left.length === undefined || right.length === undefined) {
    return undefined;
  }
  if (op === '*') {
    return left.length + right.length - 1;
  }
  if (op === '+' || op === '-') {
    const signed = Number(!left.unsigned && !right.unsigned);
    return Math.max(left.length, right.length) + signed;
  }
  return Math.max(left.length, right.length);
}

function isIntervalExpr(expr: unknown): expr is Interval {
  return (
    typeof expr === 'object' &&
    expr !== null &&
    'type' in expr &&
    expr.type === 'interval'
  );
}

export function intervalArithmeticType(
  interval: Interval,
  base: MysqlTypeInfo,
  state: EvaluationState
): MysqlTypeInfo {
  const value = getExprMysqlType(interval.expr, state);
  const valueScale =
    interval.unit === 'microsecond'
      ? 6
      : interval.unit !== 'second'
        ? 0
        : value.type === 'DECIMAL'
          ? Math.min(value.scale ?? 0, 6)
          : value.type in INTEGER_COLUMN_LENGTH
            ? 0
            : 6;
  const scale = Math.max(base.scale ?? 0, valueScale);
  if (base.type === 'DATE' && SUB_DAY_UNITS.has(interval.unit)) {
    return { type: 'DATETIME', scale };
  }
  if (base.type === 'TIME' && !SUB_DAY_UNITS.has(interval.unit)) {
    return { type: 'DATETIME', scale };
  }
  if (base.type === 'DATE') {
    return { type: 'DATE' };
  }
  if (base.type === 'TIMESTAMP') {
    return { type: 'DATETIME', scale };
  }
  return TEMPORAL_TYPES.has(base.type)
    ? { type: base.type, scale }
    : { type: 'CHAR' };
}

export function isNullLiteral(expr: unknown): boolean {
  return (
    typeof expr === 'object' &&
    expr !== null &&
    'type' in expr &&
    expr.type === 'null'
  );
}

const BOOLEAN_OPERATORS: ReadonlySet<string> = new Set([
  '=',
  '<>',
  '!=',
  '<',
  '<=',
  '>',
  '>=',
  '<=>',
  'LIKE',
  'NOT LIKE',
  'REGEXP',
  'RLIKE',
  'NOT REGEXP',
  'NOT RLIKE',
  'SOUNDS LIKE',
  'IN',
  'NOT IN',
  'BETWEEN',
  'NOT BETWEEN',
  'AND',
  'OR',
  'XOR',
  '&&',
  '||',
  'IS NOT',
  'MEMBER OF',
]);

function charInfoOf(operand: MysqlTypeInfo): MysqlTypeInfo {
  if (operand.type === 'NULL') {
    return { type: 'VARCHAR', length: 0 };
  }
  const temporalChars = TEMPORAL_TEXT_CHARS[operand.type];
  if (temporalChars !== undefined) {
    const fsp = operand.scale ?? 0;
    return {
      type: 'VARCHAR',
      length: (temporalChars + (fsp > 0 ? fsp + 1 : 0)) * 4,
    };
  }
  if (operand.type === 'JSON') {
    return { type: 'LONGTEXT', length: MAX_LONGBLOB_BYTES };
  }
  if (operand.type === 'DOUBLE') {
    return { type: 'VARCHAR', length: MAX_DOUBLE_CHARS * 4 };
  }
  if (
    operand.type === 'DECIMAL' &&
    operand.precision !== undefined &&
    operand.scale !== undefined
  ) {
    const width = operand.precision + 1 + (operand.scale > 0 ? 1 : 0);
    return { type: 'VARCHAR', length: width * 4 };
  }
  if (
    INTEGER_COLUMN_LENGTH[operand.type] !== undefined &&
    operand.length !== undefined
  ) {
    return { type: 'VARCHAR', length: operand.length * 4 };
  }
  return {
    type: 'VARCHAR',
    length:
      operand.type === 'VARCHAR' || operand.type === 'CHAR'
        ? operand.length
        : undefined,
  };
}

const MAX_DOUBLE_CHARS = 22;

const SYSTEM_VARIABLE_TEXT_BYTES = 21845 * 4;

function _columnRefMysqlType(
  expr: ColumnRef,
  state: EvaluationState
): MysqlTypeInfo | null {
  const refInfo = state.columnRefMap?.get(expr);
  if (refInfo?.resultIndex !== undefined && refInfo.column) {
    return getExprMysqlType(refInfo.column.expr, state);
  }
  if (!refInfo?.from) {
    return null;
  }
  const info = state.tableInfoMap?.get(refInfo.from);
  const columnName = info?.isCaseSensitive
    ? String(expr.column)
    : String(expr.column).toLowerCase();
  const column = info?.columns.find((c) =>
    info.isCaseSensitive ? c.name === columnName : c.name_lc === columnName
  );
  return _specMysqlType(column, expr.collate);
}
function _specMysqlType(
  column: QueryColumnInfo | undefined,
  collate: unknown
): MysqlTypeInfo {
  const isJsonCollated = collate && (column?.mysqlType ?? 'JSON') === 'JSON';
  const isCharColumn =
    column !== undefined &&
    (column.mysqlType === 'CHAR' || column.mysqlType === 'VARCHAR');
  const length =
    isCharColumn && column.length !== undefined
      ? column.length * 4
      : (column?.displayLength ??
        column?.length ??
        INTEGER_COLUMN_LENGTH[column?.mysqlType ?? '']);
  const columnType =
    column?.mysqlType === 'NUMERIC'
      ? 'DECIMAL'
      : column?.mysqlType === 'REAL'
        ? 'DOUBLE'
        : column?.mysqlType;
  return {
    type: isJsonCollated ? 'LONGTEXT' : (columnType ?? 'JSON'),
    length: isJsonCollated ? 4294967295 : length,
    precision: column?.precision,
    scale:
      column?.scale ??
      column?.fsp ??
      (column?.mysqlType === 'INT' ? 0 : undefined),
    unsigned: column?.mysqlType === 'BIT' ? true : column?.unsigned,
    members: column?.members,
    derivedNull: column?.mysqlType === 'NULL' || undefined,
  };
}

export function targetMysqlType(
  castTarget: CastTarget | undefined
): MysqlTypeInfo | null {
  const target = castTarget && normalizeFloat(castTarget);
  const dataType = target?.dataType.toUpperCase();
  switch (dataType) {
    case 'CHAR':
    case 'VARCHAR':
      return { type: 'VARCHAR' };
    case 'JSON':
      return { type: 'JSON', length: MAX_JSON_BYTES };
    case 'SIGNED':
    case 'SIGNED INTEGER':
      return { type: 'BIGINT', length: 21 };
    case 'UNSIGNED':
    case 'UNSIGNED INTEGER':
      return { type: 'BIGINT', length: 21, unsigned: true };
    case 'DECIMAL':
      return {
        type: 'DECIMAL',
        precision:
          target?.length === undefined || target.length === 0
            ? DEFAULT_DECIMAL_PRECISION
            : target.length,
        scale: target?.scale ?? 0,
      };
    case 'DOUBLE':
    case 'DOUBLE PRECISION':
    case 'REAL':
      return { type: 'DOUBLE' };
    case 'FLOAT':
      return { type: 'FLOAT' };
    case 'YEAR':
      return { type: 'YEAR', length: 4, unsigned: true };
    case 'BINARY':
      return { type: 'VARBINARY', length: target?.length };
    case 'DATE':
      return { type: 'DATE' };
    case 'DATETIME':
      return { type: 'DATETIME', scale: target?.length ?? 0 };
    case 'TIME':
      return { type: 'TIME', scale: target?.length ?? 0 };
    default:
      return null;
  }
}

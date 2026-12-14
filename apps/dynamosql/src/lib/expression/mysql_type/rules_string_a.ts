import { MAX_LONGBLOB_BYTES } from '@/constants/mysql_type';
import { concatPartLength, integerDigits } from '@/lib/helpers/merge_types';

import {
  getExprMysqlType,
  getUsingCharset,
  isNullLiteral,
} from './mysql_type_expression';

import type { EvaluationState } from '../evaluate';
import type { FunctionRule } from './functions';
import type { MysqlTypeInfo } from './mysql_type_expression';

const CHAR_BYTES = 4;
const EXPORT_SET_BITS = 64;
const INTEGER_FAMILY_TYPES: ReadonlySet<string> = new Set([
  'TINYINT',
  'SMALLINT',
  'MEDIUMINT',
  'INT',
  'BIGINT',
]);
const BLOB_TEXT_TYPES: ReadonlySet<string> = new Set([
  'TEXT',
  'MEDIUMTEXT',
  'LONGTEXT',
  'JSON',
]);

function hasBlobText(infos: (MysqlTypeInfo | null | undefined)[]): boolean {
  return infos.some((info) => info && BLOB_TEXT_TYPES.has(info.type));
}

function armBytes(info: MysqlTypeInfo | null | undefined): number | undefined {
  if (info && BLOB_TEXT_TYPES.has(info.type)) {
    return info.length ?? MAX_LONGBLOB_BYTES;
  }
  return concatPartLength(info ?? null);
}

function eltArmBytes(
  info: MysqlTypeInfo | null | undefined
): number | undefined {
  if (info && INTEGER_FAMILY_TYPES.has(info.type)) {
    return ((integerDigits(info) ?? 0) + 1) * CHAR_BYTES;
  }
  return armBytes(info);
}

function eltRule(args: unknown[], state: EvaluationState): MysqlTypeInfo {
  const arms = args
    .slice(1)
    .filter((arg) => !isNullLiteral(arg))
    .map((arg) => getExprMysqlType(arg, state));
  if (arms.length === 0) {
    return { type: 'VARBINARY', length: 0 };
  }
  const lengths = arms.map(eltArmBytes);
  const length = lengths.some((len) => len === undefined)
    ? undefined
    : Math.max(...lengths.map((len) => len ?? 0));
  if (hasBlobText(arms)) {
    return {
      type: 'LONGTEXT',
      length: Math.max(...arms.map(armBytes).map((len) => len ?? 0)),
    };
  }
  return { type: 'VARCHAR', length };
}

function makeSetRule(args: unknown[], state: EvaluationState): MysqlTypeInfo {
  const elements = args.slice(1).map((arg) => getExprMysqlType(arg, state));
  if (elements.every((info) => info.type === 'NULL')) {
    return { type: 'VARBINARY', length: elements.length - 1 };
  }
  const lengths = elements.map(concatPartLength);
  if (lengths.some((len) => len === undefined)) {
    return { type: 'VARCHAR', length: undefined };
  }
  const total = lengths.reduce<number>((sum, len) => sum + (len ?? 0), 0);
  return {
    type: 'VARCHAR',
    length: total + (elements.length - 1) * CHAR_BYTES,
  };
}

function exportSetRule(args: unknown[], state: EvaluationState): MysqlTypeInfo {
  const [, onArg, offArg, separatorArg] = args;
  const infos = [onArg, offArg, separatorArg].map((arg) =>
    arg === undefined ? null : getExprMysqlType(arg, state)
  );
  const [onInfo, offInfo, separatorInfo] = infos;
  const separatorWidth =
    separatorArg === undefined ? CHAR_BYTES : (armBytes(separatorInfo) ?? 0);
  const bitWidth = Math.max(armBytes(onInfo) ?? 0, armBytes(offInfo) ?? 0);
  const length =
    EXPORT_SET_BITS * bitWidth + (EXPORT_SET_BITS - 1) * separatorWidth;
  if (hasBlobText([onInfo, offInfo, separatorInfo])) {
    return { type: 'LONGTEXT', length };
  }
  return { type: 'VARCHAR', length };
}

function charRule(args: unknown[]): MysqlTypeInfo {
  const length = args.length * CHAR_BYTES;
  return getUsingCharset(args.at(-1)) === ''
    ? { type: 'VARBINARY', length }
    : { type: 'VARCHAR', length };
}

function insertRule(args: unknown[], state: EvaluationState): MysqlTypeInfo {
  const [strArg, , , newArg] = args;
  const strInfo = getExprMysqlType(strArg, state);
  const newInfo = getExprMysqlType(newArg, state);
  const length = (armBytes(strInfo) ?? 0) + (armBytes(newInfo) ?? 0);
  if (strInfo.type === 'BLOB') {
    return { type: 'BLOB', length };
  }
  if (strInfo.type === 'TEXT') {
    return { type: 'TEXT', length };
  }
  if (hasBlobText([strInfo, newInfo])) {
    return { type: 'LONGTEXT', length };
  }
  if (newInfo.type === 'TEXT' || newInfo.type === 'BLOB') {
    return { type: 'TEXT', length };
  }
  return { type: 'VARCHAR', length };
}

function formatRule(args: unknown[], state: EvaluationState): MysqlTypeInfo {
  const chars =
    (concatPartLength(getExprMysqlType(args[0], state)) ?? 0) / CHAR_BYTES;
  const maxDecimals = 30;
  const separators = Math.floor(chars / 3) + 2;
  return {
    type: 'VARCHAR',
    length: (chars + separators + maxDecimals) * CHAR_BYTES,
  };
}

export const StringARules: Record<string, FunctionRule> = {
  format: formatRule,
  elt: eltRule,
  make_set: makeSetRule,
  export_set: exportSetRule,
  char: charRule,
  insert: insertRule,
};

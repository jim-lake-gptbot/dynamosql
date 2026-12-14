import { concatPartLength } from '@/lib/helpers/merge_types';

import { getExprMysqlType, isNullLiteral } from './mysql_type_expression';

import type { EvaluationState } from '../evaluate';
import type { FunctionRule } from './functions';
import type { MysqlTypeInfo } from './mysql_type_expression';

const CHAR_BYTES = 4;
const SHA2_CHARS_BY_BITS: Partial<Record<number, number>> = {
  224: 56,
  256: 64,
  384: 96,
  512: 128,
};
const BASE64_LINE_CHARS = 76;

const LARGE_RESULT_BYTES: Record<string, Partial<Record<string, number>>> = {
  to_base64: {
    TEXT: 5665888,
    BLOB: 1416464,
    MEDIUMTEXT: 67108864,
    MEDIUMBLOB: 67108864,
    LONGTEXT: 67108864,
    LONGBLOB: 67108864,
    JSON: 67108864,
  },
  from_base64: {
    TEXT: 196605,
    BLOB: 49151,
    MEDIUMTEXT: 16777216,
    MEDIUMBLOB: 12582911,
    LONGTEXT: 16777216,
    LONGBLOB: 16777216,
    JSON: 16777216,
  },
  quote: {
    TEXT: 2097152,
    BLOB: 2097152,
    MEDIUMTEXT: 67108864,
    MEDIUMBLOB: 67108864,
    LONGTEXT: 67108864,
    LONGBLOB: 67108864,
    JSON: 67108864,
  },
  soundex: {
    TEXT: 1048560,
    BLOB: 65535,
    MEDIUMTEXT: 268435440,
    MEDIUMBLOB: 16777215,
    LONGTEXT: 4294967295,
    LONGBLOB: 4294967295,
    JSON: 4294967295,
  },
};

const BINARY_TYPES: ReadonlySet<string> = new Set([
  'BINARY',
  'VARBINARY',
  'BLOB',
  'MEDIUMBLOB',
  'LONGBLOB',
]);

function argWidth(
  fn: string,
  args: unknown[],
  state: EvaluationState,
  binaryResult: (inputBinary: boolean) => boolean,
  compute: (chars: number, bytes: number) => number
): MysqlTypeInfo {
  const arg = args[0] as { type?: string; value?: unknown } | undefined;
  if (
    arg?.type === 'single_quote_string' ||
    arg?.type === 'double_quote_string'
  ) {
    const text = String(arg.value);
    const multiplier = binaryResult(false) ? 1 : CHAR_BYTES;
    return {
      type: 'VARCHAR',
      length: compute(text.length, Buffer.byteLength(text)) * multiplier,
    };
  }
  if (isNullLiteral(arg)) {
    return { type: 'VARCHAR', length: compute(0, 0) * CHAR_BYTES };
  }
  const info = getExprMysqlType(arg, state);
  const largeBytes =
    arg?.type === 'column_ref'
      ? LARGE_RESULT_BYTES[fn]?.[info.type]
      : undefined;
  if (largeBytes !== undefined) {
    return { type: 'LONGTEXT', length: largeBytes };
  }
  const inputBinary = BINARY_TYPES.has(info.type);
  const width = concatPartLength(info) ?? 0;
  const chars = inputBinary ? width : width / CHAR_BYTES;
  const bytes = inputBinary ? chars : chars * CHAR_BYTES;
  const multiplier = binaryResult(inputBinary) ? 1 : CHAR_BYTES;
  return { type: 'VARCHAR', length: compute(chars, bytes) * multiplier };
}

export const StringBRules: Record<string, FunctionRule> = {
  md5: () => ({ type: 'VARCHAR', length: 32 * CHAR_BYTES }),
  sha1: () => ({ type: 'VARCHAR', length: 40 * CHAR_BYTES }),
  sha: () => ({ type: 'VARCHAR', length: 40 * CHAR_BYTES }),
  sha2: (args) => {
    const bits = args[1] as { type?: string; value?: unknown } | undefined;
    const chars =
      bits?.type === 'number'
        ? (SHA2_CHARS_BY_BITS[Number(bits.value)] ?? 64)
        : 128;
    return { type: 'VARCHAR', length: chars * CHAR_BYTES };
  },
  inet_ntoa: () => ({ type: 'VARCHAR', length: 31 * CHAR_BYTES }),
  to_base64: (args, state) =>
    argWidth(
      'to_base64',
      args,
      state,
      () => false,
      (_chars, bytes) => {
        const encoded = 4 * Math.ceil(bytes / 3);
        return (
          encoded + Math.max(Math.floor((encoded - 1) / BASE64_LINE_CHARS), 0)
        );
      }
    ),
  from_base64: (args, state): MysqlTypeInfo => {
    const arg = args[0] as { type?: string; value?: unknown } | undefined;
    if (isNullLiteral(arg)) {
      return { type: 'VARBINARY', length: 0 };
    }
    const info = getExprMysqlType(arg, state);
    const largeBytes =
      arg?.type === 'column_ref'
        ? LARGE_RESULT_BYTES.from_base64?.[info.type]
        : undefined;
    if (largeBytes !== undefined) {
      const type = info.type === 'BLOB' ? 'BLOB' : 'LONGBLOB';
      return { type, length: largeBytes };
    }
    const bytes = concatPartLength(info) ?? 0;
    return {
      type: 'VARBINARY',
      length: 3 * Math.floor(bytes / 4) + Math.max((bytes % 4) - 1, 0),
    };
  },
  quote: (args, state) =>
    argWidth(
      'quote',
      args,
      state,
      () => false,
      (chars) => 2 * chars + 2
    ),
  soundex: (args, state) =>
    argWidth(
      'soundex',
      args,
      state,
      (inputBinary) => inputBinary,
      (chars) => Math.max(chars, 4)
    ),
};

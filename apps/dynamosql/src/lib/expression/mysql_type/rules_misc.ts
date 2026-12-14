import { MAX_LONGBLOB_BYTES } from '@/constants/mysql_type';
import { concatPartLength, integerInfo } from '@/lib/helpers/merge_types';

import { getExprMysqlType } from './mysql_type_expression';

import type { EvaluationState } from '../evaluate';
import type { FunctionRule } from './functions';
import type { MysqlTypeInfo } from './mysql_type_expression';

const UUID_CHARS = 36;
const VERSION_CHARS = 23;
const CONV_CHARS = 65;
const AES_BLOCK_BYTES = 16;
const VARCHAR_BYTES_PER_CHAR = 4;
const AES_DECRYPT_BLOB_TYPES: Partial<
  Record<string, 'BLOB' | 'MEDIUMBLOB' | 'LONGBLOB'>
> = {
  TEXT: 'BLOB',
  BLOB: 'BLOB',
  MEDIUMTEXT: 'MEDIUMBLOB',
  MEDIUMBLOB: 'MEDIUMBLOB',
  LONGTEXT: 'LONGBLOB',
  LONGBLOB: 'LONGBLOB',
};

function aesInfo(
  args: unknown[],
  state: EvaluationState,
  decrypt: boolean
): MysqlTypeInfo {
  const info = getExprMysqlType(args[0], state);
  if (info.type === 'NULL') {
    return { type: 'VARBINARY', length: 0 };
  }
  const blobType = AES_DECRYPT_BLOB_TYPES[info.type];
  const isBinary = info.type === 'VARBINARY' || info.type === 'BINARY';
  const textBytes = concatPartLength(info) ?? 0;
  const isText = info.type === 'VARCHAR' || info.type === 'CHAR';
  const inputBytes =
    blobType || isBinary
      ? (info.length ?? MAX_LONGBLOB_BYTES)
      : Math.round(textBytes / VARCHAR_BYTES_PER_CHAR);
  if (!decrypt) {
    const sourceBytes = isText ? textBytes : inputBytes;
    const padded =
      AES_BLOCK_BYTES * (Math.floor(sourceBytes / AES_BLOCK_BYTES) + 1);
    return { type: 'VARBINARY', length: Math.min(padded, MAX_LONGBLOB_BYTES) };
  }
  return blobType
    ? { type: blobType, length: inputBytes }
    : { type: 'VARBINARY', length: inputBytes };
}

export const MiscRules: Record<string, FunctionRule> = {
  uuid: (): MysqlTypeInfo => ({ type: 'VARCHAR', length: UUID_CHARS * 4 }),
  uuid_to_bin: (): MysqlTypeInfo => ({ type: 'VARBINARY', length: 16 }),
  bin_to_uuid: (): MysqlTypeInfo => ({
    type: 'VARCHAR',
    length: UUID_CHARS * 4,
  }),
  uuid_short: (): MysqlTypeInfo => integerInfo(21, true),
  default: (args, state): MysqlTypeInfo => getExprMysqlType(args[0], state),
  random_bytes: (): MysqlTypeInfo => ({
    type: 'BLOB',
    length: 65535,
    wireType: 'VARCHAR',
  }),
  compress: (args, state): MysqlTypeInfo => {
    const info = getExprMysqlType(args[0], state);
    if (info.type === 'NULL') {
      return { type: 'VARBINARY', length: 0 };
    }
    const inputBytes = info.length ?? MAX_LONGBLOB_BYTES;
    const overhead = Math.ceil(inputBytes / 1000) + 17;
    return {
      type: 'VARBINARY',
      length: Math.min(inputBytes + overhead, MAX_LONGBLOB_BYTES),
    };
  },
  uncompress: (): MysqlTypeInfo => ({
    type: 'LONGBLOB',
    length: MAX_LONGBLOB_BYTES,
  }),
  uncompressed_length: (): MysqlTypeInfo => integerInfo(10),
  aes_encrypt: (args, state): MysqlTypeInfo => aesInfo(args, state, false),
  aes_decrypt: (args, state): MysqlTypeInfo => aesInfo(args, state, true),
  version: (): MysqlTypeInfo => ({
    type: 'VARCHAR',
    length: VERSION_CHARS * 4,
  }),
  connection_id: (): MysqlTypeInfo => integerInfo(21, true),
  conv: (): MysqlTypeInfo => ({ type: 'VARCHAR', length: CONV_CHARS * 4 }),
  rand: (): MysqlTypeInfo => ({ type: 'DOUBLE' }),
  format_bytes: (): MysqlTypeInfo => ({ type: 'VARCHAR', length: 11 * 4 }),
  format_pico_time: (): MysqlTypeInfo => ({ type: 'VARCHAR', length: 11 * 4 }),
};

import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomBytes,
  randomUUID,
} from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';

import { CHARSETS, COLLATIONS } from '@/constants/mysql';
import {
  FAMILY_BY_MYSQL_TYPE,
  INTEGER_FAMILIES,
  NUMERIC_FAMILIES,
} from '@/constants/mysql_type';
import { SQLError } from '@/error';
import { assertArgCount } from '@/lib/helpers/arg_count';
import { COLLATION_CHARSET_MAP } from '@/lib/helpers/charset';
import { collationName } from '@/lib/helpers/collation';
import {
  convertBigInt,
  convertNum,
  convertString,
} from '@/lib/helpers/sql_conversion';
import { SQLJson } from '@/lib/types/sql_json';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprCoercibility, getExprCollation } from '../collation';
import { getExprMysqlType } from '../mysql_type';

import { equalsOperator } from './func_comparison';
import { getValue } from './get_value';

import type { ExprArgument } from '../collation/types';
import type { GetValueResult, RowFunc } from '../evaluate';
import type {
  CompileState,
  FunctionHandler,
  SyncGetValueResult,
} from './types';
import type {
  Binary,
  Function as FunctionExpr,
} from 'node-sql-parser/build/mysql';

const UUID_BODY =
  '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const UUID_PATTERN = new RegExp(
  `^(${UUID_BODY}|[0-9a-f]{32}|\\{${UUID_BODY}\\})$`,
  'i'
);

const QUOTE_ESCAPES: Partial<Record<string, string>> = {
  '\0': '\\0',
  '\\': '\\\\',
  "'": "\\'",
  '\x1a': '\\Z',
};

const SHA2_ALGORITHMS: Partial<Record<number, string>> = {
  0: 'sha256',
  224: 'sha224',
  256: 'sha256',
  384: 'sha384',
  512: 'sha512',
};

const SOUNDEX_CODES: Partial<Record<string, string>> = {
  B: '1',
  F: '1',
  P: '1',
  V: '1',
  C: '2',
  G: '2',
  J: '2',
  K: '2',
  Q: '2',
  S: '2',
  X: '2',
  Z: '2',
  D: '3',
  T: '3',
  L: '4',
  M: '5',
  N: '5',
  R: '6',
};

function staticOrThrow(compute: () => MysqlValue): GetValueResult {
  try {
    return { kind: 'static', value: compute() };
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

export function bytesOf(
  expr: ExprArgument,
  state: CompileState
): (value: MysqlValue) => Buffer | null {
  const info = getExprMysqlType(expr, state);
  const { timeZone } = state.session;
  if (FAMILY_BY_MYSQL_TYPE[info.type] === 'binary') {
    return (value) =>
      value === null
        ? null
        : Buffer.from(
            value instanceof SQLJson ? String(value) : (value as string)
          );
  }
  const decimals = info.type === 'DECIMAL' ? info.scale : undefined;
  const encoding = textEncoding(getExprCollation(expr, state));
  return (value) => {
    const text = convertString({ value, decimals, timeZone });
    return text === null ? null : Buffer.from(text, encoding);
  };
}

export function textEncoding(coll: COLLATIONS): BufferEncoding {
  return COLLATION_CHARSET_MAP[coll] === CHARSETS.LATIN1 ? 'latin1' : 'utf8';
}

export function bytesAsLatin1(
  expr: unknown,
  state: CompileState
): (value: MysqlValue) => MysqlValue {
  const toBytes = bytesOf(expr as ExprArgument, state);
  return (value) => toBytes(value)?.toString('latin1') ?? null;
}

export function finishByteMode(
  expr: unknown,
  state: CompileState,
  compute: (values: MysqlValue[]) => MysqlValue
): (values: MysqlValue[]) => MysqlValue {
  if (FAMILY_BY_MYSQL_TYPE[getExprMysqlType(expr, state).type] !== 'binary') {
    return compute;
  }
  return (values) => {
    const text = compute(values);
    return text === null ? null : Buffer.from(text as string, 'latin1');
  };
}

function compileUnary(
  expr: FunctionExpr,
  state: CompileState,
  convert: (value: MysqlValue) => MysqlValue
): GetValueResult {
  assertArgCount(expr, 1);
  getExprMysqlType(expr, state);
  const arg = getValue(expr.args.value[0], state);
  if (arg.kind === 'static') {
    return { kind: 'static', value: convert(arg.value) };
  }
  return {
    kind: 'row',
    func: (runState, row) => convert(arg.func(runState, row)),
  };
}

function digest(
  expr: FunctionExpr,
  state: CompileState,
  algorithm: string
): GetValueResult {
  assertArgCount(expr, 1);
  const toBytes = bytesOf(expr.args.value[0], state);
  return compileUnary(expr, state, (value) => {
    const bytes = toBytes(value);
    return bytes === null
      ? null
      : createHash(algorithm).update(bytes).digest('hex');
  });
}

function hex(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const operand = getExprMysqlType(expr.args.value[0], state);
  const family = FAMILY_BY_MYSQL_TYPE[operand.type];
  if (family && NUMERIC_FAMILIES.has(family)) {
    const toInteger = INTEGER_FAMILIES.has(family)
      ? convertBigInt
      : (value: MysqlValue): bigint | null => {
          const num = convertNum(value);
          return num === null
            ? null
            : BigInt(Math.sign(num) * Math.round(Math.abs(num)));
        };
    return compileUnary(expr, state, (value) => {
      const integer = toInteger(value);
      return integer === null
        ? null
        : (integer < 0n ? (1n << 64n) + integer : integer)
            .toString(16)
            .toUpperCase();
    });
  }
  const toBytes = bytesOf(expr.args.value[0], state);
  return compileUnary(
    expr,
    state,
    (value) => toBytes(value)?.toString('hex').toUpperCase() ?? null
  );
}

function unhex(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const { timeZone } = state.session;
  return compileUnary(expr, state, (value) => {
    const text = convertString({ value, timeZone });
    if (text === null || !/^[0-9A-Fa-f]*$/.test(text)) {
      return null;
    }
    return Buffer.from(text.length % 2 === 1 ? `0${text}` : text, 'hex');
  });
}

function operandCollationName(
  operand: ExprArgument,
  state: CompileState
): string {
  const isJsonColumn =
    operand !== undefined &&
    'type' in operand &&
    operand.type === 'column_ref' &&
    getExprMysqlType(operand, state).type === 'JSON';
  const coll = isJsonColumn
    ? COLLATIONS.BINARY
    : getExprCollation(operand, state);
  return collationName(coll);
}

function charset(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  getExprMysqlType(expr, state);
  const operand = expr.args.value[0];
  return staticOrThrow(() =>
    operandCollationName(operand, state).replace(/_.*/, '')
  );
}

function collation(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  getExprMysqlType(expr, state);
  const operand = expr.args.value[0];
  return staticOrThrow(() => operandCollationName(operand, state));
}

function coercibility(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  getExprMysqlType(expr, state);
  return staticOrThrow(() => getExprCoercibility(expr.args.value[0], state));
}

function bitLength(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const toBytes = bytesOf(expr.args.value[0], state);
  return compileUnary(expr, state, (value) => {
    const bytes = toBytes(value);
    return bytes === null ? null : bytes.length * 8;
  });
}

function soundex(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const { timeZone } = state.session;
  return compileUnary(expr, state, (value) => {
    const text = convertString({ value, timeZone });
    if (text === null) {
      return null;
    }
    const letters = text.toUpperCase().replaceAll(/[^A-Z]/g, '');
    const first = letters[0];
    if (first === undefined) {
      return '';
    }
    let result = first;
    let prev = SOUNDEX_CODES[first] ?? '';
    for (const letter of letters.slice(1)) {
      const code = SOUNDEX_CODES[letter];
      if (code && code !== prev) {
        result += code;
        prev = code;
      }
    }
    return result.padEnd(4, '0');
  });
}

function soundexCall(operand: Binary['left']): FunctionExpr {
  return {
    type: 'function',
    name: { name: [{ type: 'default', value: 'SOUNDEX' }] },
    args: { type: 'expr_list', value: [operand] },
    over: null,
  } as unknown as FunctionExpr;
}

export function soundsLikeOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return equalsOperator(
    { ...expr, left: soundexCall(expr.left), right: soundexCall(expr.right) },
    state
  );
}

function quote(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const { timeZone } = state.session;
  const info = getExprMysqlType(expr.args.value[0], state);
  const decimals = info.type === 'DECIMAL' ? info.scale : undefined;
  return compileUnary(expr, state, (value) => {
    const text = convertString({ value, decimals, timeZone });
    if (text === null) {
      return 'NULL';
    }
    const escaped = text.replaceAll(
      /[\0\\'\x1a]/g,
      (char) => QUOTE_ESCAPES[char] ?? char
    );
    return `'${escaped}'`;
  });
}

function sha2(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 2);
  getExprMysqlType(expr, state);
  const toBytes = bytesOf(expr.args.value[0], state);
  const text = getValue(expr.args.value[0], state);
  const bits = getValue(expr.args.value[1], state);
  if (text.kind === 'static' && bits.kind === 'static') {
    return { kind: 'static', value: hash(text.value, bits.value) };
  }
  const readText: RowFunc =
    text.kind === 'static' ? () => text.value : text.func;
  const readBits: RowFunc =
    bits.kind === 'static' ? () => bits.value : bits.func;
  return {
    kind: 'row',
    func: (runState, row) =>
      hash(readText(runState, row), readBits(runState, row)),
  };
  function hash(value: MysqlValue, bitsValue: MysqlValue): MysqlValue {
    const bytes = toBytes(value);
    const bitCount = convertNum(bitsValue);
    if (bytes === null || bitCount === null) {
      return null;
    }
    const algorithm = SHA2_ALGORITHMS[Math.round(bitCount)];
    return algorithm === undefined
      ? null
      : createHash(algorithm).update(bytes).digest('hex');
  }
}

function crc32(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const toBytes = bytesOf(expr.args.value[0], state);
  return compileUnary(expr, state, (value) => {
    const bytes = toBytes(value);
    if (bytes === null) {
      return null;
    }
    let crc = 0xffffffff;
    for (const byte of bytes) {
      crc ^= byte;
      for (let j = 0; j < 8; j++) {
        crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
      }
    }
    return (crc ^ 0xffffffff) >>> 0;
  });
}

function toBase64(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const toBytes = bytesOf(expr.args.value[0], state);
  return compileUnary(expr, state, (value) => {
    const bytes = toBytes(value);
    return bytes === null
      ? null
      : bytes.toString('base64').replaceAll(/(.{76})(?=.)/g, '$1\n');
  });
}

function fromBase64(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const { timeZone } = state.session;
  return compileUnary(expr, state, (value) => {
    const text = convertString({ value, timeZone });
    if (text === null) {
      return null;
    }
    const clean = text.replaceAll(/\s/g, '');
    return /^[A-Za-z0-9+/]*={0,2}$/.test(clean) && clean.length % 4 === 0
      ? Buffer.from(clean, 'base64')
      : null;
  });
}

function uuid(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 0);
  getExprMysqlType(expr, state);
  return { kind: 'row', func: () => randomUUID() };
}

function combineTwo(
  left: SyncGetValueResult,
  right: SyncGetValueResult,
  compute: (leftValue: MysqlValue, rightValue: MysqlValue) => MysqlValue
): GetValueResult {
  if (left.kind === 'static' && right.kind === 'static') {
    return staticOrThrow(() => compute(left.value, right.value));
  }
  const readLeft: RowFunc =
    left.kind === 'static' ? () => left.value : left.func;
  const readRight: RowFunc =
    right.kind === 'static' ? () => right.value : right.func;
  return {
    kind: 'row',
    func: (runState, row) =>
      compute(readLeft(runState, row), readRight(runState, row)),
  };
}

function compileOptionalSwap(
  operand: unknown,
  state: CompileState
): SyncGetValueResult {
  return operand === undefined
    ? { kind: 'static', value: 0 }
    : getValue(operand, state);
}

function uuidToBin(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1, 2);
  getExprMysqlType(expr, state);
  const { timeZone } = state.session;
  const text = getValue(expr.args.value[0], state);
  const swap = compileOptionalSwap(expr.args.value[1], state);
  return combineTwo(text, swap, (value, swapValue) => {
    if (value === null) {
      return null;
    }
    const uuidText = convertString({ value, timeZone }) ?? '';
    if (!UUID_PATTERN.test(uuidText)) {
      throw new SQLError({
        err: 'ER_WRONG_VALUE_FOR_TYPE',
        args: ['string', uuidText, 'uuid_to_bin'],
      });
    }
    const bytes = Buffer.from(uuidText.replaceAll(/[{}-]/g, ''), 'hex');
    if (!convertNum(swapValue)) {
      return bytes;
    }
    return Buffer.concat([
      bytes.subarray(6, 8),
      bytes.subarray(4, 6),
      bytes.subarray(0, 4),
      bytes.subarray(8),
    ]);
  });
}

function binToUuid(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1, 2);
  getExprMysqlType(expr, state);
  const toBytes = bytesOf(expr.args.value[0], state);
  const bin = getValue(expr.args.value[0], state);
  const swap = compileOptionalSwap(expr.args.value[1], state);
  return combineTwo(bin, swap, (value, swapValue) => {
    const bytes = toBytes(value);
    if (bytes === null) {
      return null;
    }
    if (bytes.length !== 16) {
      throw new SQLError({
        err: 'ER_WRONG_VALUE_FOR_TYPE',
        args: ['string', bytes.toString('hex'), 'bin_to_uuid'],
      });
    }
    const ordered = convertNum(swapValue)
      ? Buffer.concat([
          bytes.subarray(4, 8),
          bytes.subarray(2, 4),
          bytes.subarray(0, 2),
          bytes.subarray(8),
        ])
      : bytes;
    const digits = ordered.toString('hex');
    return [
      digits.slice(0, 8),
      digits.slice(8, 12),
      digits.slice(12, 16),
      digits.slice(16, 20),
      digits.slice(20),
    ].join('-');
  });
}

let nextUuidShort = 1n;

function uuidShort(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 0);
  getExprMysqlType(expr, state);
  return { kind: 'row', func: () => nextUuidShort++ };
}

function randomBytesOf(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  getExprMysqlType(expr, state);
  const length = getValue(expr.args.value[0], state);
  const readLength: RowFunc =
    length.kind === 'static' ? () => length.value : length.func;
  return {
    kind: 'row',
    func: (runState, row) => {
      const num = convertNum(readLength(runState, row));
      if (num === null) {
        return null;
      }
      const count = Math.round(num);
      if (count < 1 || count > 1024) {
        throw new SQLError({ err: 'ER_DATA_OUT_OF_RANGE' });
      }
      return randomBytes(count);
    },
  };
}

function compress(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const toBytes = bytesOf(expr.args.value[0], state);
  return compileUnary(expr, state, (value) => {
    const bytes = toBytes(value);
    if (bytes === null) {
      return null;
    }
    if (bytes.length === 0) {
      return Buffer.alloc(0);
    }
    const header = Buffer.alloc(4);
    header.writeUInt32LE(bytes.length);
    return Buffer.concat([header, deflateSync(bytes)]);
  });
}

function uncompress(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const toBytes = bytesOf(expr.args.value[0], state);
  return compileUnary(expr, state, (value) => {
    const bytes = toBytes(value);
    if (bytes === null) {
      return null;
    }
    if (bytes.length === 0) {
      return Buffer.alloc(0);
    }
    try {
      return inflateSync(bytes.subarray(4));
    } catch {
      return null;
    }
  });
}

function uncompressedLength(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1);
  const toBytes = bytesOf(expr.args.value[0], state);
  return compileUnary(expr, state, (value) => {
    const bytes = toBytes(value);
    if (bytes === null) {
      return null;
    }
    return bytes.length <= 4 ? 0 : bytes.readUInt32LE(0) & 0x3fffffff;
  });
}

function foldAesKey(key: Buffer): Buffer {
  const folded = Buffer.alloc(16);
  for (const [index, byte] of key.entries()) {
    folded[index % 16] = (folded[index % 16] ?? 0) ^ byte;
  }
  return folded;
}

function aesEncrypt(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 2, 3);
  const toData = bytesOf(expr.args.value[0], state);
  const toKey = bytesOf(expr.args.value[1], state);
  const data = getValue(expr.args.value[0], state);
  const key = getValue(expr.args.value[1], state);
  return combineTwo(data, key, (dataValue, keyValue) => {
    const plain = toData(dataValue);
    const keyBytes = toKey(keyValue);
    if (plain === null || keyBytes === null) {
      return null;
    }
    const cipher = createCipheriv('aes-128-ecb', foldAesKey(keyBytes), null);
    return Buffer.concat([cipher.update(plain), cipher.final()]);
  });
}

function aesDecrypt(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 2, 3);
  const toData = bytesOf(expr.args.value[0], state);
  const toKey = bytesOf(expr.args.value[1], state);
  const data = getValue(expr.args.value[0], state);
  const key = getValue(expr.args.value[1], state);
  return combineTwo(data, key, (dataValue, keyValue) => {
    const cipherBytes = toData(dataValue);
    const keyBytes = toKey(keyValue);
    if (cipherBytes === null || keyBytes === null) {
      return null;
    }
    try {
      const decipher = createDecipheriv(
        'aes-128-ecb',
        foldAesKey(keyBytes),
        null
      );
      return Buffer.concat([decipher.update(cipherBytes), decipher.final()]);
    } catch {
      return null;
    }
  });
}

function isUuid(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const { timeZone } = state.session;
  return compileUnary(expr, state, (value) => {
    const text = convertString({ value, timeZone });
    return text === null ? null : Number(UUID_PATTERN.test(text));
  });
}

function inetAton(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  const { timeZone } = state.session;
  return compileUnary(expr, state, (value) => {
    const text = convertString({ value, timeZone });
    if (text === null) {
      return null;
    }
    const parts = text.split('.');
    if (parts.length > 4 || !parts.every((part) => /^\d+$/.test(part))) {
      return null;
    }
    const values = parts.map(Number);
    const last = values.pop() ?? 0;
    if (values.some((part) => part > 255)) {
      return null;
    }
    const shift = 5 - parts.length;
    if (last > 256 ** shift - 1) {
      return null;
    }
    const head = values.reduce((acc, part) => acc * 256 + part, 0);
    return head * 256 ** shift + last;
  });
}

function inetNtoa(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 1);
  return compileUnary(expr, state, (value) => {
    const num = convertNum(value);
    const n = num === null ? null : Math.round(num);
    if (n === null || n < 0 || n > 4294967295) {
      return null;
    }
    return [n >>> 24, n >>> 16, n >>> 8, n]
      .map((octet) => octet & 0xff)
      .join('.');
  });
}

export const StringEncodingFunctions: Record<string, FunctionHandler> = {
  hex,
  unhex,
  charset,
  collation,
  coercibility,
  bit_length: bitLength,
  soundex,
  quote,
  md5: (expr, state) => digest(expr, state, 'md5'),
  sha1: (expr, state) => digest(expr, state, 'sha1'),
  sha: (expr, state) => digest(expr, state, 'sha1'),
  sha2,
  crc32,
  to_base64: toBase64,
  from_base64: fromBase64,
  uuid,
  uuid_to_bin: uuidToBin,
  bin_to_uuid: binToUuid,
  uuid_short: uuidShort,
  random_bytes: randomBytesOf,
  compress,
  uncompress,
  uncompressed_length: uncompressedLength,
  aes_encrypt: aesEncrypt,
  aes_decrypt: aesDecrypt,
  is_uuid: isUuid,
  inet_aton: inetAton,
  inet_ntoa: inetNtoa,
};

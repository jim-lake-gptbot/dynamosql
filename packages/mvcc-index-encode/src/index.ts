import type { MysqlType } from 'node-sql-parser/build/mysql';
import type { CollationName } from './collations';
import { createBtreeEncoder } from './btree_encoder';
import {
  createBtreeScanner as createBtreeScannerImpl,
  type KeyRange,
} from './btree_scanner';
import { createHashEncoder } from './hash_encoder';
import { planIndex, type BtreePlan } from './index_plan';

export { COLLATION_NAMES, type CollationName } from './collations';
export { canonicalString } from './canonical_string';
export { getCanonicalBytes, getWeightStringBytes } from './max_bytes';
export { INDEX_TX_ID_BYTES } from './index_tx_id';
export { weightString } from './weight_string';
export type { KeyRange } from './btree_scanner';

export const STORAGE_VERSION = 2;

type CharacterType =
  | 'CHAR'
  | 'VARCHAR'
  | 'NCHAR'
  | 'NVARCHAR'
  | 'CHARACTER VARYING'
  | 'TINYTEXT'
  | 'TEXT'
  | 'MEDIUMTEXT'
  | 'LONGTEXT';
type BinaryType =
  'BINARY' | 'VARBINARY' | 'TINYBLOB' | 'BLOB' | 'MEDIUMBLOB' | 'LONGBLOB';
type IntegerType =
  | 'TINYINT'
  | 'SMALLINT'
  | 'MEDIUMINT'
  | 'INT'
  | 'INTEGER'
  | 'BIGINT'
  | 'BOOL'
  | 'BOOLEAN';
type DecimalType = 'DECIMAL' | 'DEC' | 'NUMERIC';
type FloatingType = 'FLOAT' | 'REAL' | 'DOUBLE' | 'DOUBLE PRECISION';

type ValuesFor<T extends MysqlType, V> = Record<T, V>;
type MysqlValueMap = ValuesFor<
  Exclude<IntegerType, 'BIGINT'> | FloatingType | 'DATE' | 'TIME' | 'YEAR',
  number
> &
  ValuesFor<'BIGINT' | 'SERIAL' | 'DATETIME' | 'TIMESTAMP', bigint> &
  ValuesFor<DecimalType | 'BIT', number | bigint> &
  ValuesFor<CharacterType, string> &
  ValuesFor<BinaryType, Buffer>;

type ColumnFormat<T extends keyof MysqlValueMap> = (T extends CharacterType
  ? { readonly collation: CollationName }
  : { readonly collation?: never }) &
  (T extends CharacterType | BinaryType | 'BIT'
    ? { readonly length: number }
    : { readonly length?: never }) &
  (T extends DecimalType
    ? { readonly precision: number; readonly scale: number }
    : { readonly precision?: never; readonly scale?: never }) & {
    readonly unsigned?: T extends IntegerType ? boolean : never;
  };

export type IndexColumn = {
  [T in keyof MysqlValueMap]: {
    readonly mysqlType: T;
    readonly nullable?: boolean;
  } & ColumnFormat<T>;
}[keyof MysqlValueMap];

type Columns = readonly [IndexColumn, ...IndexColumn[]];

export interface BtreeIndexSpec {
  readonly indexType: 'BTREE';
  readonly columns: Columns;
}

export interface HashIndexSpec {
  readonly indexType: 'HASH';
  readonly unique: boolean;
  readonly columns: Columns;
}

export type IndexSpec = BtreeIndexSpec | HashIndexSpec;

type NullableValue<C extends IndexColumn> = C extends {
  readonly nullable?: infer N;
}
  ? true extends N
    ? null
    : never
  : never;

export type EncodedPrimaryKey = number | bigint | string | Buffer;

type LengthsBelow<
  Limit extends number,
  Seen extends number[] = [],
> = Seen['length'] extends Limit
  ? Seen[number]
  : LengthsBelow<Limit, [...Seen, Seen['length']]>;

type NumberOrWide<
  N extends number,
  Small extends number,
  Wide,
> = number extends N ? number | Wide : N extends Small ? number : Wide;

type DecimalValue<C extends IndexColumn, Wide> = C extends {
  readonly precision: infer P extends number;
}
  ? NumberOrWide<P, LengthsBelow<16>, Wide>
  : never;

type ColumnInput<
  C extends IndexColumn,
  T extends keyof MysqlValueMap = C['mysqlType'],
> = T extends DecimalType
  ? DecimalValue<C, bigint>
  : T extends 'BIT'
    ? C extends { readonly length: infer M extends number }
      ? NumberOrWide<M, LengthsBelow<54>, bigint>
      : never
    : MysqlValueMap[T];

type ColumnValues<C extends Columns> = {
  readonly [K in keyof C]: ColumnInput<C[K]> | NullableValue<C[K]>;
};

// A character key must fit strictly below 32 bytes at one byte per ASCII or four per utf8mb4 character.
type KeyForLength<L extends number, Short extends number> = number extends L
  ? string | Buffer
  : L extends Short
    ? string
    : Buffer;

type CharacterKey<
  L extends number,
  C extends CollationName,
> = C extends `ascii_${string}`
  ? KeyForLength<L, LengthsBelow<32>>
  : KeyForLength<L, LengthsBelow<8>>;

type NumericHashType = IntegerType | FloatingType | 'SERIAL' | 'BIT';

type SingleHashKey<
  C extends IndexColumn,
  T extends MysqlType = C['mysqlType'],
> = T extends NumericHashType
  ? ColumnInput<C, T>
  : T extends DecimalType
    ? DecimalValue<C, Buffer>
    : T extends CharacterType
      ? C extends {
          readonly collation: infer Name extends CollationName;
          readonly length: infer L extends number;
        }
        ? CharacterKey<L, Name>
        : never
      : Buffer;

type NonNullHashKey<C extends Columns> = C extends readonly [
  IndexColumn,
  IndexColumn,
  ...IndexColumn[],
]
  ? Buffer
  : SingleHashKey<C[0]> | (number extends C['length'] ? Buffer : never);

type HasNullableColumn<C extends readonly IndexColumn[]> = C extends readonly [
  infer First extends IndexColumn,
  ...infer Rest extends IndexColumn[],
]
  ? First extends { readonly nullable: true }
    ? true
    : | (null extends NullableValue<First> ? true : never)
      | HasNullableColumn<Rest>
  : null extends NullableValue<C[number]>
    ? boolean
    : false;

type UniqueHashEncoder<
  C extends Columns,
  Nullable extends boolean = HasNullableColumn<C>,
> = Nullable extends true
  ? (
      values: ColumnValues<C>,
      txId: number | bigint,
      changeOrdinal: number,
      encodedPrimaryKey: EncodedPrimaryKey
    ) => readonly [Buffer, number | bigint]
  : (
      values: ColumnValues<C>,
      txId: number | bigint,
      changeOrdinal: number
    ) => readonly [NonNullHashKey<C>, number | bigint];

type NonUniqueHashEncoder<
  C extends Columns,
  Nullable extends boolean = HasNullableColumn<C>,
> = Nullable extends true
  ? (
      values: ColumnValues<C>,
      txId: number | bigint,
      changeOrdinal: number,
      encodedPrimaryKey: EncodedPrimaryKey
    ) => readonly [Buffer, Buffer]
  : (
      values: ColumnValues<C>,
      txId: number | bigint,
      changeOrdinal: number
    ) => readonly [NonNullHashKey<C>, Buffer];

type BtreeEncoder<C extends Columns> = (
  values: ColumnValues<C>,
  txId: number | bigint,
  changeOrdinal: number
) => readonly ['ALL', Buffer];

type IndexEncoder<S extends IndexSpec> = S extends BtreeIndexSpec
  ? BtreeEncoder<S['columns']>
  : S extends { readonly unique: true }
    ? UniqueHashEncoder<S['columns']>
    : S extends { readonly unique: false }
      ? NonUniqueHashEncoder<S['columns']>
      : UniqueHashEncoder<S['columns']> | NonUniqueHashEncoder<S['columns']>;

export function getMaxIndexBytes(spec: IndexSpec): number {
  return planIndex(spec).maxBytes;
}

type Leading<T extends readonly unknown[]> = T extends readonly [
  ...infer Init,
  unknown,
]
  ? T | Leading<Init>
  : T;

export type IndexPrefix<C extends Columns> = Leading<ColumnValues<C>>;

export interface ScanBound<C extends Columns> {
  readonly values: IndexPrefix<C>;
  readonly inclusive: boolean;
}

export interface BtreeScanner<C extends Columns> {
  range: (
    lower: ScanBound<C>,
    upper: ScanBound<C>,
    snapshotTxId?: number | bigint
  ) => KeyRange | null;
  like: (leading: IndexPrefix<C>, prefixText: string) => KeyRange;
}

export function createBtreeScanner<const S extends BtreeIndexSpec>(
  spec: S
): BtreeScanner<S['columns']> {
  const plan = planIndex(spec);
  return createBtreeScannerImpl(plan as BtreePlan);
}

export function createIndexEncoder<const S extends IndexSpec>(
  spec: S
): IndexEncoder<S> {
  const plan = planIndex(spec);
  const encoder =
    plan.indexType === 'BTREE'
      ? createBtreeEncoder(plan)
      : createHashEncoder(plan);
  return encoder as unknown as IndexEncoder<S>;
}

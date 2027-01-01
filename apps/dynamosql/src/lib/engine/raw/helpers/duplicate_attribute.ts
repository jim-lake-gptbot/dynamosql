import { SQLError } from '@/error';
import type { CellValue } from '@/lib/engine/index';
import { SQLDecimal } from '@/lib/types/sql_decimal';
import type { AttributeValue, NativeType } from '@/tools/dynamodb';
import { nativeToValue, valueToNative } from '@/tools/dynamodb_helper';

export function orNull(cell: CellValue | undefined): CellValue {
  return cell ?? null;
}

export function toCell(attr: AttributeValue | undefined): unknown {
  if (attr === undefined || attr.NULL) {
    return null;
  } else if (attr.N !== undefined) {
    return Number(attr.N);
  } else if (attr.BOOL !== undefined) {
    return attr.BOOL ? 1 : 0;
  } else if (attr.B !== undefined) {
    return Buffer.from(attr.B);
  } else if (attr.S !== undefined) {
    return attr.S;
  }
  return valueToNative(attr);
}

export function toAttribute(cell: unknown): AttributeValue {
  if (cell === null || cell === undefined) {
    return { NULL: true };
  } else if (Buffer.isBuffer(cell)) {
    return { B: cell };
  } else if (typeof cell === 'number' || typeof cell === 'bigint') {
    return { N: String(cell) };
  } else if (cell instanceof SQLDecimal) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  } else if (typeof cell === 'object') {
    return nativeToValue(cell as NativeType);
  }
  return { S: String(cell) };
}

export function isSameCell(left: unknown, right: unknown): boolean {
  return JSON.stringify(left ?? null) === JSON.stringify(right);
}

export function findKey(record: object, name: string): string {
  return (
    Object.keys(record).find(
      (key) => key.toLowerCase() === name.toLowerCase()
    ) ?? name
  );
}

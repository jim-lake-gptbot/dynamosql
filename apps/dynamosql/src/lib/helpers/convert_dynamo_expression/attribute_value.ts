import { SQLJson } from '@/lib/types/sql_json';

import type { AttributeValue } from '@aws-sdk/client-dynamodb';

export function toAttributeValue(value: unknown): AttributeValue | undefined {
  const node = value instanceof SQLJson ? value.node : value;
  if (node === null) {
    return { NULL: true };
  }
  if (typeof node === 'string') {
    return { S: node };
  }
  if (typeof node === 'number') {
    return Number.isFinite(node) ? { N: String(node) } : undefined;
  }
  if (typeof node === 'bigint') {
    return { N: String(node) };
  }
  if (typeof node === 'boolean') {
    return { BOOL: node };
  }
  if (node instanceof Uint8Array) {
    return { B: node };
  }
  if (Array.isArray(node)) {
    const list: AttributeValue[] = [];
    for (const element of node) {
      const converted = toAttributeValue(element);
      if (converted === undefined) {
        return undefined;
      }
      list.push(converted);
    }
    return { L: list };
  }
  if (typeof node === 'object') {
    const proto = Object.getPrototypeOf(node);
    if (proto !== Object.prototype && proto !== null) {
      return undefined;
    }
    const map: Record<string, AttributeValue> = {};
    for (const [key, member] of Object.entries(node)) {
      const converted = toAttributeValue(member);
      if (converted === undefined) {
        return undefined;
      }
      map[key] = converted;
    }
    return { M: map };
  }
  return undefined;
}

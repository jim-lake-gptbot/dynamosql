import type { Session } from '@/session';

import { staticCell } from '../run_value';

import {
  attributeOf,
  hasExplicitCaseInsensitiveCollation,
  isColumnRef,
} from './convert_expression';

import type { ColumnRefInfo } from '../column_ref_helper';
import type { SqlNode } from './convert_condition';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { ColumnRef, From } from 'node-sql-parser/build/mysql';

export interface KeyAttribute {
  name: string;
  type: 'S' | 'N' | 'B';
}

export interface ExtractKeyResult {
  key: Record<string, AttributeValue> | null;
  rest: SqlNode[];
}

interface ExtractKeyState {
  session: Session;
  signal: AbortSignal;
  from: From;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  isWrite?: boolean;
}

export function extractKey(
  where: SqlNode | null | undefined,
  key_schema: KeyAttribute[],
  state: ExtractKeyState
): ExtractKeyResult {
  if (!where) {
    return { key: null, rest: [] };
  }
  const conjuncts: SqlNode[] = [];
  flattenAnd(where, conjuncts);
  const used = new Set<number>();
  const key: Record<string, AttributeValue> = {};
  for (const keyAttr of key_schema) {
    const keyName = keyAttr.name.toLowerCase();
    const index = conjuncts.findIndex((conjunct, i) => {
      if (
        used.has(i) ||
        !('type' in conjunct) ||
        conjunct.type !== 'binary_expr' ||
        conjunct.operator !== '='
      ) {
        return false;
      }
      const leftIsKey =
        attributeOf(conjunct.left, state)?.toLowerCase() === keyName;
      const rightIsKey =
        attributeOf(conjunct.right, state)?.toLowerCase() === keyName;
      const constantNode = leftIsKey
        ? conjunct.right
        : rightIsKey
          ? conjunct.left
          : null;
      if (
        !constantNode ||
        isColumnRef(constantNode) ||
        hasExplicitCaseInsensitiveCollation(
          [conjunct.left, conjunct.right],
          state
        )
      ) {
        return false;
      }
      const value = staticCell(constantNode, state)?.value;
      const isNumber =
        (typeof value === 'number' && Number.isFinite(value)) ||
        typeof value === 'bigint';
      const attr: AttributeValue | null =
        keyAttr.type === 'S' && typeof value === 'string'
          ? { S: value }
          : keyAttr.type === 'N' && isNumber
            ? { N: String(value) }
            : keyAttr.type === 'B' && Buffer.isBuffer(value)
              ? { B: value }
              : null;
      if (attr) {
        key[keyAttr.name] = attr;
      }
      return attr !== null;
    });
    if (index < 0) {
      return { key: null, rest: [] };
    }
    used.add(index);
  }
  return { key, rest: conjuncts.filter((_, index) => !used.has(index)) };
}

function flattenAnd(node: SqlNode, out: SqlNode[]): void {
  if (
    'type' in node &&
    node.type === 'binary_expr' &&
    node.operator.toUpperCase() === 'AND'
  ) {
    flattenAnd(node.left, out);
    flattenAnd(node.right, out);
  } else {
    out.push(node);
  }
}

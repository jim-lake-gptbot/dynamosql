import type { IndexKeyPart, SortDirection } from '../engine';
import type { ExpressionValue } from 'node-sql-parser/build/mysql';

interface KeyPartNode {
  column?: unknown;
  suffix?: unknown;
  order_by?: unknown;
  type?: unknown;
}

export function indexKeyParts(nodes: readonly KeyPartNode[]): IndexKeyPart[] {
  return nodes.map((node): IndexKeyPart => {
    const direction: SortDirection =
      typeof node.order_by === 'string' &&
      node.order_by.toUpperCase() === 'DESC'
        ? 'DESC'
        : 'ASC';
    if (node.type === 'column_ref' && node.column !== undefined) {
      const match = /^\((\d+)\)$/.exec(String(node.suffix ?? ''));
      return {
        column: String(node.column),
        prefixLength: match ? Number(match[1]) : null,
        direction,
      };
    }
    return { expression: node as ExpressionValue, direction };
  });
}

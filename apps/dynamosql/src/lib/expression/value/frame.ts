import { SQLError } from '@/error';

import type { Frame, FrameBound } from '../evaluate';
import type { FrameBoundNode, WindowOver, WindowSpecification } from './types';
import type {
  AggrFunc,
  Function as FunctionExpr,
} from 'node-sql-parser/build/mysql';

export function isWindowOver(value: unknown): value is WindowOver {
  return (
    typeof value === 'object' &&
    value !== null &&
    'type' in value &&
    value.type === 'window' &&
    'as_window_specification' in value
  );
}

export function getWindowSpecification(over: WindowOver): WindowSpecification {
  const spec = over.as_window_specification;
  if (typeof spec === 'string') {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  return spec.window_specification;
}

function parseBound(node: FrameBoundNode): FrameBound {
  const text = String(node.value).trim();
  if (/^current row$/i.test(text)) {
    return 0;
  }
  if (/^unbounded (preceding|following)$/i.test(text)) {
    return 'unbounded';
  }
  const match = /^(\d+)\s+(preceding|following)$/i.exec(text);
  if (!match) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  const [, amount = '0', direction = ''] = match;
  return (direction.toLowerCase() === 'preceding' ? -1 : 1) * Number(amount);
}

export function resolveFrame(expr: AggrFunc | FunctionExpr): Frame | null {
  const over = (expr as { over?: unknown }).over;
  if (!isWindowOver(over)) {
    return null;
  }
  const spec = getWindowSpecification(over);
  const clause = spec.window_frame_clause;
  if (!clause) {
    return spec.orderby?.length
      ? { start: 'unbounded', end: 'peer_group_end' }
      : { start: 'unbounded', end: 'unbounded' };
  }
  if (clause.type === 'rows') {
    return { start: parseBound(clause.expr), end: 0 };
  }
  const [start, end] = clause.right.value;
  if (clause.left.value !== 'rows' || !start || !end) {
    throw new SQLError({ err: 'ER_NOT_SUPPORTED_YET' });
  }
  return { start: parseBound(start), end: parseBound(end) };
}

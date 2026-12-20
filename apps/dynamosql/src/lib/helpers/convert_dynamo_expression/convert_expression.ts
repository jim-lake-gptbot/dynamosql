import type { EvaluationState } from '@/lib/expression';
import type { ExprArgument } from '@/lib/expression/collation';
import {
  COERCIBILITY,
  getExprCoercibility,
  getExprCollation,
} from '@/lib/expression/collation';

import { isCaseInsensitive, isPadCollation } from '../collation';
import { staticCell } from '../run_value';

import { toAttributeValue } from './attribute_value';
import { convertCondition } from './convert_condition';

import type {
  ConvertConditionResult,
  ConvertConditionState,
  SqlNode,
} from './convert_condition';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type { Binary, ColumnRef } from 'node-sql-parser/build/mysql';

type ConvertFunc = (
  expr: Binary,
  state: ConvertConditionState
) => ConvertConditionResult;

const NULL_TYPE_VALUE: AttributeValue = { S: 'NULL' };

const OPERATOR_FLIP: Record<string, string> = {
  '=': '=',
  '<>': '<>',
  '<': '>',
  '<=': '>=',
  '>': '<',
  '>=': '<=',
};

const MAX_IN_LIST = 100;

export function isColumnRef(node: SqlNode): node is ColumnRef {
  return 'type' in node && node.type === 'column_ref';
}

export function attributeOf(
  node: SqlNode,
  state: Pick<ConvertConditionState, 'from' | 'columnRefMap'>
): string | null {
  if (!isColumnRef(node)) {
    return null;
  }
  if (state.columnRefMap.get(node)?.from !== state.from) {
    return null;
  }
  return String(node.column);
}

function constantAttribute(
  node: SqlNode,
  state: ConvertConditionState
): AttributeValue | null {
  if (isColumnRef(node)) {
    return null;
  }
  const cell = staticCell(node, state);
  if (!cell) {
    return null;
  }
  return toAttributeValue(cell.value) ?? null;
}

function expressionList(node: SqlNode): SqlNode[] | null {
  if (!('type' in node) || node.type !== 'expr_list' || !('value' in node)) {
    return null;
  }
  return Array.isArray(node.value) ? (node.value as SqlNode[]) : null;
}

export function hasExplicitCaseInsensitiveCollation(
  operands: ExprArgument[],
  state: EvaluationState
): boolean {
  const collation = getExprCollation(operands, state);
  return (
    getExprCoercibility(operands, state) === COERCIBILITY.EXPLICIT &&
    (isCaseInsensitive(collation) || isPadCollation(collation))
  );
}

function isOrderable(av: AttributeValue): boolean {
  return av.S !== undefined || av.N !== undefined || av.B !== undefined;
}

function notNullGuard(name: string, state: ConvertConditionState): string {
  const nullType = state.builder.value(NULL_TYPE_VALUE);
  return `attribute_exists(${name}) AND NOT attribute_type(${name}, ${nullType})`;
}

function isNullPredicate(name: string, state: ConvertConditionState): string {
  const nullType = state.builder.value(NULL_TYPE_VALUE);
  return `(attribute_not_exists(${name}) OR attribute_type(${name}, ${nullType}))`;
}

function columnAndConstant(
  expr: Binary,
  state: ConvertConditionState
): { attr: string; constant: AttributeValue; flipped: boolean } | null {
  const leftIsColumn = isColumnRef(expr.left);
  const rightIsColumn = isColumnRef(expr.right);
  if (leftIsColumn === rightIsColumn) {
    return null;
  }
  const columnNode = leftIsColumn ? expr.left : expr.right;
  const constantNode = leftIsColumn ? expr.right : expr.left;
  const attr = attributeOf(columnNode, state);
  const constant = constantAttribute(constantNode, state);
  if (attr === null || constant === null) {
    return null;
  }
  return { attr, constant, flipped: !leftIsColumn };
}

function compareAttribute(
  attr: string,
  op: string,
  constant: AttributeValue,
  state: ConvertConditionState
): string {
  const name = state.builder.name(attr);
  const predicate = `${name} ${op} ${state.builder.value(constant)}`;
  return op === '<>'
    ? `(${notNullGuard(name, state)} AND ${predicate})`
    : predicate;
}

function comparison(
  expr: Binary,
  state: ConvertConditionState
): ConvertConditionResult {
  const parts = columnAndConstant(expr, state);
  if (
    !parts ||
    parts.constant.NULL === true ||
    hasExplicitCaseInsensitiveCollation([expr.left, expr.right], state)
  ) {
    return { err: 'unsupported', value: null };
  }
  const normalized = expr.operator === '!=' ? '<>' : expr.operator;
  const isOrdering = normalized !== '=' && normalized !== '<>';
  if (isOrdering && !isOrderable(parts.constant)) {
    return { err: 'unsupported', value: null };
  }
  const op = parts.flipped
    ? (OPERATOR_FLIP[normalized] ?? normalized)
    : normalized;
  return {
    err: null,
    value: compareAttribute(parts.attr, op, parts.constant, state),
  };
}

function nullSafeEqual(
  expr: Binary,
  state: ConvertConditionState
): ConvertConditionResult {
  const parts = columnAndConstant(expr, state);
  if (
    !parts ||
    hasExplicitCaseInsensitiveCollation([expr.left, expr.right], state)
  ) {
    return { err: 'unsupported', value: null };
  }
  if (parts.constant.NULL === true) {
    return {
      err: null,
      value: isNullPredicate(state.builder.name(parts.attr), state),
    };
  }
  return {
    err: null,
    value: compareAttribute(parts.attr, '=', parts.constant, state),
  };
}

function nullTest(
  expr: Binary,
  state: ConvertConditionState
): ConvertConditionResult {
  const attr = attributeOf(expr.left, state);
  const isNullLiteral = 'type' in expr.right && expr.right.type === 'null';
  if (attr === null || !isNullLiteral) {
    return { err: 'unsupported', value: null };
  }
  const name = state.builder.name(attr);
  if (expr.operator.toLowerCase() === 'is not') {
    return { err: null, value: `(${notNullGuard(name, state)})` };
  }
  return { err: null, value: isNullPredicate(name, state) };
}

function betweenTest(
  expr: Binary,
  state: ConvertConditionState
): ConvertConditionResult {
  const attr = attributeOf(expr.left, state);
  const bounds = expressionList(expr.right);
  if (attr === null || !bounds || bounds.length !== 2) {
    return { err: 'unsupported', value: null };
  }
  const [lowNode, highNode] = bounds;
  if (
    !lowNode ||
    !highNode ||
    hasExplicitCaseInsensitiveCollation([expr.left, lowNode, highNode], state)
  ) {
    return { err: 'unsupported', value: null };
  }
  const low = constantAttribute(lowNode, state);
  const high = constantAttribute(highNode, state);
  if (!low || !high || !isOrderable(low) || !isOrderable(high)) {
    return { err: 'unsupported', value: null };
  }
  const name = state.builder.name(attr);
  const between = `${name} BETWEEN ${state.builder.value(low)} AND ${state.builder.value(high)}`;
  if (expr.operator.toLowerCase() === 'not between') {
    return {
      err: null,
      value: `(${notNullGuard(name, state)} AND NOT (${between}))`,
    };
  }
  return { err: null, value: between };
}

function inTest(
  expr: Binary,
  state: ConvertConditionState
): ConvertConditionResult {
  const attr = attributeOf(expr.left, state);
  const items = expressionList(expr.right);
  if (
    attr === null ||
    !items ||
    items.length < 1 ||
    items.length > MAX_IN_LIST
  ) {
    return { err: 'unsupported', value: null };
  }
  if (hasExplicitCaseInsensitiveCollation([expr.left, ...items], state)) {
    return { err: 'unsupported', value: null };
  }
  const placeholders: string[] = [];
  for (const item of items) {
    const av = constantAttribute(item, state);
    if (!av || av.NULL === true) {
      return { err: 'unsupported', value: null };
    }
    placeholders.push(state.builder.value(av));
  }
  const name = state.builder.name(attr);
  const inList = `${name} IN (${placeholders.join(', ')})`;
  if (expr.operator.toLowerCase() === 'not in') {
    return {
      err: null,
      value: `(${notNullGuard(name, state)} AND NOT (${inList}))`,
    };
  }
  return { err: null, value: inList };
}

function logical(
  expr: Binary,
  state: ConvertConditionState
): ConvertConditionResult {
  const left = convertCondition(expr.left, state);
  const right = convertCondition(expr.right, state);
  const err = left.err ?? right.err;
  if (err) {
    return { err, value: null };
  }
  return {
    err: null,
    value: `(${left.value}) ${expr.operator.toUpperCase()} (${right.value})`,
  };
}

export default {
  '=': comparison,
  '<>': comparison,
  '!=': comparison,
  '<': comparison,
  '<=': comparison,
  '>': comparison,
  '>=': comparison,
  '<=>': nullSafeEqual,
  is: nullTest,
  'is not': nullTest,
  between: betweenTest,
  'not between': betweenTest,
  in: inTest,
  'not in': inTest,
  and: logical,
  or: logical,
} as Record<string, ConvertFunc | undefined>;

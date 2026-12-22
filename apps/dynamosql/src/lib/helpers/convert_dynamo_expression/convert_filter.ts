import type { SubqueryValues } from '@/lib/expression';
import {
  COERCIBILITY,
  getExprCoercibility,
  getExprCollation,
} from '@/lib/expression/collation';
import { isSelectSubquery } from '@/lib/helpers/ast_helper';
import { isCaseInsensitive, isPadCollation } from '@/lib/helpers/collation';
import { staticCell } from '@/lib/helpers/run_value';
import { convertTruthValue } from '@/lib/helpers/sql_conversion';

import { toAttributeValue } from './attribute_value';
import { createExpressionBuilder } from './builder';
import { attributeOf, isColumnRef } from './convert_expression';
import { extractKey } from './extract_key';

import type { ExpressionBuilder } from './builder';
import type { ConvertConditionState, SqlNode } from './convert_condition';
import type { KeyAttribute } from './extract_key';
import type { AttributeValue } from '@aws-sdk/client-dynamodb';

export interface ReadContext {
  session: ConvertConditionState['session'];
  signal: AbortSignal;
  from: ConvertConditionState['from'];
  columnRefMap: ConvertConditionState['columnRefMap'];
  subqueryValues?: SubqueryValues;
}

export interface NativeReadParams {
  where: SqlNode | null | undefined;
  hash: KeyAttribute | undefined;
  range: KeyAttribute | undefined;
  projection: string[] | undefined;
  context: ReadContext;
}

export type NativeReadPlan = {
  filter?: string;
  projection?: string;
  names?: Record<string, string>;
  values?: Record<string, AttributeValue>;
} & (
  | { mode: 'get'; key: Record<string, AttributeValue> }
  | { mode: 'query'; keyCondition: string }
  | { mode: 'scan' }
);

interface FilterState extends ReadContext {
  builder: ExpressionBuilder;
  forbidden: ReadonlySet<string>;
  defaultTrue: boolean;
}

type FilterResult =
  | { kind: 'cond'; text: string }
  | { kind: 'const'; value: boolean }
  | { kind: 'unsupported' };

type Operand =
  | { kind: 'attr'; name: string }
  | { kind: 'value'; av: AttributeValue }
  | { kind: 'null' };

const TRUE: FilterResult = { kind: 'const', value: true };
const FALSE: FilterResult = { kind: 'const', value: false };
const UNSUPPORTED: FilterResult = { kind: 'unsupported' };
const NULL_TYPE: AttributeValue = { S: 'NULL' };
const NEVER_ATTRIBUTE = '__dynamosql_never__';
const MAX_IN_LIST = 100;
const COMPARE_OPS: Record<string, string> = {
  '=': '=',
  '!=': '<>',
  '<>': '<>',
  '<': '<',
  '<=': '<=',
  '>': '>',
  '>=': '>=',
};
const RANGE_OPS: Record<string, string> = {
  '=': '=',
  '<': '>',
  '<=': '>=',
  '>': '<',
  '>=': '<=',
};

export function planNativeRead(params: NativeReadParams): NativeReadPlan {
  const { where, hash, range, projection, context } = params;
  const keys = [hash, range].filter(
    (key): key is KeyAttribute => key !== undefined
  );
  const builder = createExpressionBuilder();
  const projectionText = projection
    ?.map((name) => builder.name(name))
    .join(', ');
  const base: FilterState = {
    ...context,
    builder,
    forbidden: new Set(),
    defaultTrue: true,
  };
  if (where && hash) {
    const full = extractKey(where, keys, context);
    if (full.key) {
      return finish(builder, {
        mode: 'get',
        key: full.key,
        projection: projectionText,
      });
    }
    const hashPin = extractKey(where, [hash], context);
    const hashValue = hashPin.key?.[hash.name];
    if (hashValue) {
      const state: FilterState = {
        ...base,
        forbidden: new Set(keys.map((key) => key.name.toLowerCase())),
      };
      let keyCondition = `${builder.name(hash.name)} = ${builder.value(hashValue)}`;
      if (range) {
        const rangeName = range.name.toLowerCase();
        let rangeCondition: { op: string; av: AttributeValue } | undefined;
        for (const conjunct of conjunctsOf(where)) {
          if (
            !('type' in conjunct) ||
            conjunct.type !== 'binary_expr' ||
            RANGE_OPS[conjunct.operator] === undefined
          ) {
            continue;
          }
          const leftIsKey =
            attributeOf(conjunct.left, base)?.toLowerCase() === rangeName;
          const rightIsKey =
            attributeOf(conjunct.right, base)?.toLowerCase() === rangeName;
          if (leftIsKey === rightIsKey) {
            continue;
          }
          const operand = operandOf(
            leftIsKey ? conjunct.right : conjunct.left,
            base
          );
          if (
            operand?.kind !== 'value' ||
            operand.av[range.type] === undefined ||
            hasExplicitCaseInsensitiveCollation(
              [conjunct.left, conjunct.right],
              base
            )
          ) {
            continue;
          }
          const op = leftIsKey
            ? conjunct.operator
            : RANGE_OPS[conjunct.operator];
          if (op !== undefined) {
            rangeCondition = { op, av: operand.av };
            break;
          }
        }
        if (rangeCondition) {
          keyCondition += ` AND ${builder.name(range.name)} ${rangeCondition.op} ${builder.value(rangeCondition.av)}`;
        }
      }
      return finish(builder, {
        mode: 'query',
        keyCondition,
        filter: filterText(where, state),
        projection: projectionText,
      });
    }
  }
  return finish(builder, {
    mode: 'scan',
    filter: where ? filterText(where, base) : undefined,
    projection: projectionText,
  });
}

function finish(
  builder: ExpressionBuilder,
  body: NativeReadPlan & { filter?: string; projection?: string }
): NativeReadPlan {
  const text = [
    body.filter,
    body.projection,
    body.mode === 'query' ? body.keyCondition : undefined,
  ].join(' ');
  const used = new Set(text.match(/[#:]\w+/g) ?? []);
  const names = Object.fromEntries(
    Object.entries(builder.names).filter(([placeholder]) =>
      used.has(placeholder)
    )
  );
  const values = Object.fromEntries(
    Object.entries(builder.values).filter(([placeholder]) =>
      used.has(placeholder)
    )
  );
  return {
    ...body,
    names: Object.keys(names).length > 0 ? names : undefined,
    values: Object.keys(values).length > 0 ? values : undefined,
  };
}

function conjunctsOf(node: SqlNode): SqlNode[] {
  if (
    'type' in node &&
    node.type === 'binary_expr' &&
    node.operator.toLowerCase() === 'and'
  ) {
    return [...conjunctsOf(node.left), ...conjunctsOf(node.right)];
  }
  return [node];
}

function filterText(where: SqlNode, state: FilterState): string | undefined {
  const result = convertFilter(where, state);
  if (result.kind === 'cond') {
    return result.text;
  }
  if (result.kind === 'const' && !result.value) {
    const never = state.builder.name(NEVER_ATTRIBUTE);
    return `attribute_exists(${never}) AND attribute_not_exists(${never})`;
  }
  return undefined;
}

function operandOf(
  node: SqlNode | null | undefined,
  state: FilterState
): Operand | undefined {
  if (!node) {
    return undefined;
  }
  if (isColumnRef(node)) {
    const name = attributeOf(node, state);
    if (name === null || state.forbidden.has(name.toLowerCase())) {
      return undefined;
    }
    return { kind: 'attr', name };
  }
  if (isSelectSubquery(node)) {
    if (!state.subqueryValues?.has(node)) {
      return undefined;
    }
    const value = state.subqueryValues.get(node)?.value;
    if (value === null) {
      return { kind: 'null' };
    }
    const av = typeof value === 'number' ? toAttributeValue(value) : undefined;
    return av ? { kind: 'value', av } : undefined;
  }
  const cell = staticCell(node, state);
  if (!cell) {
    return undefined;
  }
  if (cell.value === null) {
    return { kind: 'null' };
  }
  const av = toAttributeValue(cell.value);
  return av ? { kind: 'value', av } : undefined;
}

function comparable(operand: Operand, ordering: boolean): boolean {
  if (operand.kind !== 'value') {
    return true;
  }
  const { av } = operand;
  return (
    !ordering || av.S !== undefined || av.N !== undefined || av.B !== undefined
  );
}

function operandText(operand: Operand, state: FilterState): string {
  if (operand.kind === 'attr') {
    return state.builder.name(operand.name);
  }
  return operand.kind === 'value' ? state.builder.value(operand.av) : 'NULL';
}

function hasExplicitCaseInsensitiveCollation(
  nodes: SqlNode[],
  state: FilterState
): boolean {
  const collation = getExprCollation(nodes, state);
  return (
    getExprCoercibility(nodes, state) === COERCIBILITY.EXPLICIT &&
    (isCaseInsensitive(collation) || isPadCollation(collation))
  );
}

function isNullPredicate(name: string, state: FilterState): string {
  return `attribute_not_exists(${name}) OR attribute_type(${name}, ${state.builder.value(NULL_TYPE)})`;
}

function notNullPredicate(name: string, state: FilterState): string {
  return `attribute_exists(${name}) AND NOT attribute_type(${name}, ${state.builder.value(NULL_TYPE)})`;
}

function convertFilter(
  node: SqlNode | null | undefined,
  state: FilterState
): FilterResult {
  if (!node || !('type' in node)) {
    return UNSUPPORTED;
  }
  if (node.type === 'column_ref') {
    const operand = operandOf(node, state);
    if (operand?.kind !== 'attr') {
      return UNSUPPORTED;
    }
    const name = state.builder.name(operand.name);
    const zero = state.builder.value({ N: '0' });
    const empty = state.builder.value({ S: '' });
    const falsy = state.builder.value({ BOOL: false });
    return {
      kind: 'cond',
      text: `${notNullPredicate(name, state)} AND ${name} <> ${zero} AND ${name} <> ${empty} AND ${name} <> ${falsy}`,
    };
  }
  if (node.type === 'bool' && 'value' in node) {
    return { kind: 'const', value: node.value };
  }
  if (node.type === 'unary_expr' || node.type === 'binary_expr') {
    const folded = staticCell(node, state);
    if (folded) {
      return { kind: 'const', value: convertTruthValue(folded.value) === 1 };
    }
  }
  if (node.type === 'unary_expr') {
    const negationOp = node.operator.toLowerCase();
    if (negationOp !== 'not' && negationOp !== '!') {
      return UNSUPPORTED;
    }
    const inner = convertFilter(node.expr, { ...state, defaultTrue: false });
    if (inner.kind === 'unsupported') {
      return UNSUPPORTED;
    }
    if (inner.kind === 'const') {
      return { kind: 'const', value: !inner.value };
    }
    return { kind: 'cond', text: `NOT (${inner.text})` };
  }
  if (node.type !== 'binary_expr') {
    return UNSUPPORTED;
  }
  const op = node.operator.toLowerCase();
  if (op === 'and') {
    const left = convertFilter(node.left, state);
    const right = convertFilter(node.right, state);
    const resolvedLeft =
      left.kind === 'unsupported' && state.defaultTrue ? TRUE : left;
    const resolvedRight =
      right.kind === 'unsupported' && state.defaultTrue ? TRUE : right;
    if (
      resolvedLeft.kind === 'unsupported' ||
      resolvedRight.kind === 'unsupported'
    ) {
      return UNSUPPORTED;
    }
    if (isConst(resolvedLeft, false) || isConst(resolvedRight, false)) {
      return FALSE;
    }
    if (isConst(resolvedLeft, true)) {
      return resolvedRight;
    }
    if (isConst(resolvedRight, true)) {
      return resolvedLeft;
    }
    return joinBoth(resolvedLeft, resolvedRight, 'AND');
  }
  if (op === 'or') {
    const left = convertFilter(node.left, state);
    const right = convertFilter(node.right, state);
    if (left.kind === 'unsupported' || right.kind === 'unsupported') {
      return state.defaultTrue ? TRUE : UNSUPPORTED;
    }
    if (isConst(left, true) || isConst(right, true)) {
      return TRUE;
    }
    if (isConst(left, false)) {
      return right;
    }
    if (isConst(right, false)) {
      return left;
    }
    return joinBoth(left, right, 'OR');
  }
  const compareOp = COMPARE_OPS[op];
  if (compareOp !== undefined) {
    const left = operandOf(node.left, state);
    const right = operandOf(node.right, state);
    if (
      !left ||
      !right ||
      hasExplicitCaseInsensitiveCollation([node.left, node.right], state)
    ) {
      return UNSUPPORTED;
    }
    if (left.kind === 'null' || right.kind === 'null') {
      return FALSE;
    }
    if (left.kind === 'value' && right.kind === 'value') {
      return UNSUPPORTED;
    }
    const ordering = compareOp !== '=' && compareOp !== '<>';
    if (!comparable(left, ordering) || !comparable(right, ordering)) {
      return UNSUPPORTED;
    }
    const predicate = `${operandText(left, state)} ${compareOp} ${operandText(right, state)}`;
    if (compareOp !== '<>') {
      return { kind: 'cond', text: predicate };
    }
    const guards = [left, right]
      .filter((operand) => operand.kind === 'attr')
      .map(
        (operand) => `(${notNullPredicate(operandText(operand, state), state)})`
      );
    return { kind: 'cond', text: [...guards, predicate].join(' AND ') };
  }
  if (op === '<=>') {
    const left = operandOf(node.left, state);
    const right = operandOf(node.right, state);
    if (
      !left ||
      !right ||
      hasExplicitCaseInsensitiveCollation([node.left, node.right], state)
    ) {
      return UNSUPPORTED;
    }
    if (left.kind === 'null' && right.kind === 'null') {
      return TRUE;
    }
    if (left.kind === 'null' || right.kind === 'null') {
      const other = left.kind === 'null' ? right : left;
      if (other.kind !== 'attr') {
        return other.kind === 'value' ? FALSE : UNSUPPORTED;
      }
      return {
        kind: 'cond',
        text: isNullPredicate(operandText(other, state), state),
      };
    }
    if (left.kind === 'value' && right.kind === 'value') {
      return UNSUPPORTED;
    }
    if (left.kind === 'attr' && right.kind === 'attr') {
      const l = operandText(left, state);
      const r = operandText(right, state);
      return {
        kind: 'cond',
        text: `${l} = ${r} OR ((${isNullPredicate(l, state)}) AND (${isNullPredicate(r, state)}))`,
      };
    }
    return {
      kind: 'cond',
      text: `${operandText(left, state)} = ${operandText(right, state)}`,
    };
  }
  if (op === 'is' || op === 'is not') {
    const negated = op === 'is not';
    const isNullLiteral =
      'type' in node.right &&
      (node.right.type === 'null' ||
        (node.right.type === 'origin' &&
          String(node.right.value).toUpperCase() === 'UNKNOWN'));
    if (!isNullLiteral) {
      return UNSUPPORTED;
    }
    const operand = operandOf(node.left, state);
    if (!operand) {
      return UNSUPPORTED;
    }
    if (operand.kind !== 'attr') {
      return { kind: 'const', value: (operand.kind === 'null') !== negated };
    }
    const name = state.builder.name(operand.name);
    return {
      kind: 'cond',
      text: negated
        ? notNullPredicate(name, state)
        : isNullPredicate(name, state),
    };
  }
  if (op === 'in') {
    if (
      !('type' in node.right) ||
      node.right.type !== 'expr_list' ||
      !node.right.value
    ) {
      return UNSUPPORTED;
    }
    const items: SqlNode[] = [];
    for (const item of node.right.value) {
      if (
        !('type' in item) ||
        item.type === 'datatype' ||
        item.type === 'values'
      ) {
        return UNSUPPORTED;
      }
      items.push(item);
    }
    if (items.length < 1 || items.length > MAX_IN_LIST) {
      return UNSUPPORTED;
    }
    const left = operandOf(node.left, state);
    if (!left) {
      return UNSUPPORTED;
    }
    if (left.kind === 'null') {
      return FALSE;
    }
    const operands: Operand[] = [];
    for (const item of items) {
      if (isSelectSubquery(item)) {
        return UNSUPPORTED;
      }
      const operand = operandOf(item, state);
      if (!operand || operand.kind === 'null') {
        return UNSUPPORTED;
      }
      operands.push(operand);
    }
    if (
      (left.kind === 'value' && operands.every((o) => o.kind === 'value')) ||
      hasExplicitCaseInsensitiveCollation([node.left, ...items], state)
    ) {
      return UNSUPPORTED;
    }
    return {
      kind: 'cond',
      text: `${operandText(left, state)} IN (${operands.map((o) => operandText(o, state)).join(', ')})`,
    };
  }
  return UNSUPPORTED;
}

function joinBoth(
  left: FilterResult,
  right: FilterResult,
  op: 'AND' | 'OR'
): FilterResult {
  const text = [left, right]
    .map((result) => (result.kind === 'cond' ? `(${result.text})` : ''))
    .join(` ${op} `);
  return { kind: 'cond', text };
}

function isConst(result: FilterResult, value: boolean): boolean {
  return result.kind === 'const' && result.value === value;
}

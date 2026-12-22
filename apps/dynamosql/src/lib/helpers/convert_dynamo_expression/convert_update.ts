import { toJsonNative } from '@/lib/engine/raw/insert';
import { getExprMysqlType } from '@/lib/expression/mysql_type/mysql_type_expression';
import { compileNode } from '@/lib/expression/value/func_json_common';
import { getFunctionName } from '@/lib/helpers/ast_helper';
import type { ColumnRefInfo } from '@/lib/helpers/column_ref_helper';
import { toAttributeValue } from '@/lib/helpers/convert_dynamo_expression/attribute_value';
import type {
  ExpressionBuilder,
  PathSegment,
} from '@/lib/helpers/convert_dynamo_expression/builder';
import { _parsePath } from '@/lib/helpers/json_helper';
import type { SinglePathSegment } from '@/lib/helpers/json_helper';
import { staticCell } from '@/lib/helpers/run_value';
import type { Session } from '@/session';

import type { AttributeValue } from '@aws-sdk/client-dynamodb';
import type {
  ColumnRef,
  ConvertDataType,
  ExprList,
  ExpressionValue,
  ExtractFunc,
  From,
  Interval,
  Values,
  SetList,
} from 'node-sql-parser/build/mysql';

export interface ConvertUpdateState {
  session: Session;
  signal: AbortSignal;
  from: From;
  columnRefMap: Map<ColumnRef, ColumnRefInfo>;
  builder: ExpressionBuilder;
  isWrite?: boolean;
}

export interface ConvertUpdateResult {
  err: string | null;
  set_clauses: string[];
  remove_clauses: string[];
  guards: string[];
  changed(old: Record<string, AttributeValue> | undefined): boolean;
}

interface ItemPlan {
  set_clauses: string[];
  remove_clauses: string[];
  guards: string[];
  changed(old: Record<string, AttributeValue> | undefined): boolean;
}

export function convertUpdate(
  set: SetList[],
  state: ConvertUpdateState
): ConvertUpdateResult {
  const plans: ItemPlan[] = [];
  const targets = new Set<string>();
  for (const { column, value } of set) {
    const target = column.toLowerCase();
    if (targets.has(target)) {
      return unsupportedResult();
    }
    targets.add(target);

    let plan: ItemPlan | null = null;
    if ('type' in value && value.type === 'binary_expr') {
      const { operator, left, right } = value;
      let amount: unknown = null;
      if (operator === '+' || operator === '-') {
        if (isTargetRef(left, column, state)) {
          amount = right;
        } else if (operator === '+' && isTargetRef(right, column, state)) {
          amount = left;
        }
      }
      const n = amount ? staticCell(amount, state)?.value : undefined;
      const isFiniteNumber =
        typeof n === 'bigint' || (typeof n === 'number' && Number.isFinite(n));
      if (amount && isFiniteNumber) {
        const name = state.builder.name(column);
        plan = {
          set_clauses: [
            `${name} = ${name} ${operator} ${state.builder.value({ N: String(n) })}`,
          ],
          remove_clauses: [],
          guards: [
            `attribute_type(${name}, ${state.builder.value({ S: 'N' })})`,
          ],
          changed: () => Number(n) !== 0,
        };
      }
    }

    const fn = 'type' in value && value.type === 'function' ? value : null;
    const args = fn?.args?.value;
    if (
      !plan &&
      fn &&
      Array.isArray(args) &&
      isTargetRef(args[0], column, state)
    ) {
      const fnName = getFunctionName(fn.name).toUpperCase();
      if (fnName === 'JSON_ARRAY_APPEND' && args.length === 3) {
        const segments = staticPath(args[1], state);
        const av = jsonArgument(args[2], state);
        if (segments && av) {
          const path = pathFor(state.builder, column, segments);
          plan = {
            set_clauses: [
              `${path} = list_append(${path}, ${state.builder.value({ L: [av] })})`,
            ],
            remove_clauses: [],
            guards: [
              `attribute_type(${path}, ${state.builder.value({ S: 'L' })})`,
            ],
            changed: () => true,
          };
        }
      } else if (
        fnName === 'JSON_SET' &&
        args.length >= 3 &&
        args.length % 2 === 1
      ) {
        const pairs: { segments: SinglePathSegment[]; av: AttributeValue }[] =
          [];
        for (let i = 1; i < args.length; i += 2) {
          const segments = staticPath(args[i], state);
          const av = jsonArgument(args[i + 1], state);
          if (!segments || !av) {
            break;
          }
          pairs.push({ segments, av });
        }
        const isComplete = pairs.length === (args.length - 1) / 2;
        const hasIndexWithMultiple =
          pairs.length > 1 &&
          pairs.some((pair) => pair.segments.some((s) => s.kind === 'index'));
        if (
          isComplete &&
          !hasIndexWithMultiple &&
          !hasOverlap(pairs.map((pair) => pathElements(pair.segments)))
        ) {
          plan = {
            set_clauses: pairs.map(
              ({ segments, av }) =>
                `${pathFor(state.builder, column, segments)} = ${state.builder.value(av)}`
            ),
            remove_clauses: [],
            guards: pairs.map(({ segments }) => {
              if (segments.length > 0) {
                return parentGuard(state.builder, column, segments);
              }
              const name = state.builder.name(column);
              return `(attribute_exists(${name}) AND NOT attribute_type(${name}, ${state.builder.value({ S: 'NULL' })}))`;
            }),
            changed: (old) =>
              old === undefined ||
              pairs.some(({ segments, av }) => {
                const current = valueAtPath(old[column], segments);
                return current === undefined || !isSameAttribute(current, av);
              }),
          };
        }
      } else if (fnName === 'JSON_REMOVE' && args.length >= 2) {
        const paths: SinglePathSegment[][] = [];
        for (let i = 1; i < args.length; i++) {
          const segments = staticPath(args[i], state);
          if (!segments || segments.length === 0) {
            break;
          }
          paths.push(segments);
        }
        const hasIndexWithMultiple =
          paths.length > 1 &&
          paths.some((segments) => segments.some((s) => s.kind === 'index'));
        if (
          paths.length === args.length - 1 &&
          !hasIndexWithMultiple &&
          !hasOverlap(paths.map((segments) => pathElements(segments)))
        ) {
          plan = {
            set_clauses: [],
            remove_clauses: paths.map((segments) =>
              pathFor(state.builder, column, segments)
            ),
            guards: paths.map((segments) =>
              parentGuard(state.builder, column, segments)
            ),
            changed: (old) =>
              old !== undefined &&
              paths.some(
                (segments) => valueAtPath(old[column], segments) !== undefined
              ),
          };
        }
      }
    }

    if (!plan) {
      const constant = staticCell(value, state);
      const isStringLiteral =
        'type' in value &&
        (value.type === 'single_quote_string' ||
          value.type === 'double_quote_string');
      const stored = constant
        ? isStringLiteral
          ? toJsonNative(constant.value)
          : constant.value
        : undefined;
      const av = stored === undefined ? undefined : toAttributeValue(stored);
      if (av) {
        plan = {
          set_clauses: [
            `${state.builder.name(column)} = ${state.builder.value(av)}`,
          ],
          remove_clauses: [],
          guards: [],
          changed: (old) =>
            old === undefined ||
            !isSameAttribute(old[column] ?? { NULL: true }, av),
        };
      }
    }

    if (!plan) {
      return unsupportedResult();
    }
    plans.push(plan);
  }
  return {
    err: null,
    set_clauses: plans.flatMap((plan) => plan.set_clauses),
    remove_clauses: plans.flatMap((plan) => plan.remove_clauses),
    guards: plans.flatMap((plan) => plan.guards),
    changed: (old) => plans.some((plan) => plan.changed(old)),
  };
}

function unsupportedResult(): ConvertUpdateResult {
  return {
    err: 'unsupported',
    set_clauses: [],
    remove_clauses: [],
    guards: [],
    changed: () => true,
  };
}

function isTargetRef(
  expr:
    | ExpressionValue
    | ExprList
    | ExtractFunc
    | ConvertDataType
    | Interval
    | Values
    | undefined,
  column: string,
  state: ConvertUpdateState
): boolean {
  if (!expr || !('type' in expr) || expr.type !== 'column_ref') {
    return false;
  }
  if (String(expr.column).toLowerCase() !== column.toLowerCase()) {
    return false;
  }
  return state.columnRefMap.get(expr)?.from === state.from;
}

function jsonArgument(
  expr: unknown,
  state: ConvertUpdateState
): AttributeValue | undefined {
  const constant = staticCell(expr, state);
  if (!constant) {
    return undefined;
  }
  const toNode = compileNode(
    getExprMysqlType(expr, state),
    state.session.timeZone
  );
  return toAttributeValue(toNode(constant.value));
}

function staticPath(
  expr: unknown,
  state: ConvertUpdateState
): SinglePathSegment[] | null {
  const constant = staticCell(expr, state);
  if (typeof constant?.value !== 'string') {
    return null;
  }
  let segments: SinglePathSegment[];
  try {
    segments = _parsePath(constant.value);
  } catch {
    return null;
  }
  if (segments.some((s) => s.kind === 'index' && s.from_last)) {
    return null;
  }
  if (segments.some((s) => s.kind === 'key' && s.key === '')) {
    return null;
  }
  return segments;
}

function pathElements(segments: SinglePathSegment[]): PathSegment[] {
  const elements: PathSegment[] = [];
  for (const segment of segments) {
    elements.push(segment.kind === 'key' ? segment.key : segment.index);
  }
  return elements;
}

function pathFor(
  builder: ExpressionBuilder,
  column: string,
  segments: SinglePathSegment[]
): string {
  return builder.path([column, ...pathElements(segments)]);
}

function parentGuard(
  builder: ExpressionBuilder,
  column: string,
  segments: SinglePathSegment[]
): string {
  const parent = pathFor(builder, column, segments.slice(0, -1));
  const parentType = segments.at(-1)?.kind === 'index' ? 'L' : 'M';
  return `attribute_type(${parent}, ${builder.value({ S: parentType })})`;
}

function hasOverlap(paths: PathSegment[][]): boolean {
  return paths.some((left, i) =>
    paths.some(
      (right, j) =>
        i !== j &&
        left.length <= right.length &&
        left.every((element, k) => element === right[k])
    )
  );
}

function valueAtPath(
  root: AttributeValue | undefined,
  segments: SinglePathSegment[]
): AttributeValue | undefined {
  let current = root;
  for (const segment of segments) {
    if (current === undefined) {
      return undefined;
    }
    current =
      segment.kind === 'key'
        ? current.M?.[segment.key]
        : current.L?.[segment.index];
  }
  return current;
}

function isSameAttribute(left: AttributeValue, right: AttributeValue): boolean {
  if (left.L && right.L) {
    return (
      left.L.length === right.L.length &&
      left.L.every((item, i) => {
        const other = right.L[i];
        return other !== undefined && isSameAttribute(item, other);
      })
    );
  }
  if (left.M && right.M) {
    const keys = Object.keys(left.M);
    return (
      keys.length === Object.keys(right.M).length &&
      keys.every((key) => {
        const item = left.M[key];
        const other = right.M[key];
        return (
          item !== undefined &&
          other !== undefined &&
          isSameAttribute(item, other)
        );
      })
    );
  }
  if (left.B && right.B) {
    return Buffer.from(left.B).equals(right.B);
  }
  return JSON.stringify(left) === JSON.stringify(right);
}

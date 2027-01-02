import { COLLATIONS } from '@/constants/mysql';
import { NUMERIC_FAMILIES, FAMILY_BY_MYSQL_TYPE } from '@/constants/mysql_type';
import type { SourceRow } from '@/lib/handler_types';
import { assertArgCount } from '@/lib/helpers/arg_count';
import { isSelectSubquery } from '@/lib/helpers/ast_helper';
import { stringCompare } from '@/lib/helpers/collation';
import { jsonCompare } from '@/lib/helpers/json_compare';
import { convertNum, convertTruthValue } from '@/lib/helpers/sql_conversion';
import { SQLJson } from '@/lib/types/sql_json';
import type { MysqlValue } from '@/lib/types/value_type';

import { getExprCollation } from '../collation';
import { getExprMysqlType } from '../mysql_type';

import { coerceValue } from './convert';
import { isExactFamily } from './decimal_arith';
import { chooseCompare } from './func_comparison';
import { getValueAsync, getValue } from './get_value';
import { numericOperandValue } from './leaf_values';

import type { ExprArgument } from '../collation';
import type {
  AsyncFunc,
  EvaluationState,
  GetValueResult,
  RowFunc,
} from '../evaluate';
import type { MysqlTypeInfo } from '../mysql_type';
import type {
  CompileState,
  FunctionHandler,
  SyncGetValueResult,
} from './types';
import type {
  Binary,
  Case,
  Function as FunctionExpr,
} from 'node-sql-parser/build/mysql';

function coerceResult(
  arm: GetValueResult,
  from: MysqlTypeInfo,
  to: MysqlTypeInfo,
  timeZone: string
): GetValueResult {
  const isBinaryToBinary =
    FAMILY_BY_MYSQL_TYPE[from.type] === 'binary' &&
    FAMILY_BY_MYSQL_TYPE[to.type] === 'binary';
  if (
    isBinaryToBinary ||
    (from.type === to.type &&
      (to.type !== 'DECIMAL' || from.scale === to.scale))
  ) {
    return arm;
  }
  if (arm.kind === 'static') {
    return {
      kind: 'static',
      value: coerceValue(arm.value, from, to, timeZone),
    };
  }
  if (arm.kind === 'row') {
    const rowFunc = arm.func;
    return {
      kind: 'row',
      func: (runState, row) =>
        coerceValue(rowFunc(runState, row), from, to, timeZone),
    };
  }
  const asyncFunc = arm.func;
  return {
    kind: 'async',
    func: async (runState, row) =>
      coerceValue(await asyncFunc(runState, row), from, to, timeZone),
  };
}

function compileArm(
  armExpr: unknown,
  state: CompileState,
  to: MysqlTypeInfo
): GetValueResult {
  return coerceResult(
    getValueAsync(armExpr, state),
    getExprMysqlType(armExpr, state),
    to,
    state.session.timeZone
  );
}

function compileEquals(
  leftExpr: unknown,
  rightExpr: unknown,
  state: CompileState,
  numericAll: boolean
): (a: MysqlValue, b: MysqlValue) => boolean {
  const infos = [leftExpr, rightExpr].map((operand) =>
    getExprMysqlType(operand, state)
  );
  const families = infos.map((info) => FAMILY_BY_MYSQL_TYPE[info.type]);
  if (families.includes('json')) {
    return (a, b) =>
      jsonCompare(
        a instanceof SQLJson ? a.node : a,
        b instanceof SQLJson ? b.node : b
      ) === 0;
  }
  const numeric = families.some(
    (family) => family !== undefined && NUMERIC_FAMILIES.has(family)
  );
  if (numericAll || (numeric && !infos.every(isExactFamily))) {
    return (a, b) => {
      const num = convertNum(a);
      return num !== null && num === convertNum(b);
    };
  }
  const compare = chooseCompare(
    leftExpr as ExprArgument,
    rightExpr as ExprArgument,
    state
  );
  return (a, b) => compare(a, b) === 0;
}

function firstNonNull(
  argExprs: unknown[],
  state: CompileState,
  to: MysqlTypeInfo
): GetValueResult {
  const funcs: (RowFunc | AsyncFunc)[] = [];
  let isAsync = false;
  for (const argExpr of argExprs) {
    const arm = compileArm(argExpr, state, to);
    if (arm.kind === 'static') {
      if (arm.value === null) {
        continue;
      }
      if (funcs.length === 0) {
        return arm;
      }
      const { value } = arm;
      funcs.push(() => value);
      break;
    }
    funcs.push(arm.func);
    isAsync ||= arm.kind === 'async';
  }
  if (funcs.length === 0) {
    return { kind: 'static', value: null };
  }
  if (!isAsync) {
    const rowFuncs = funcs as RowFunc[];
    return {
      kind: 'row',
      func: (runState, row) => {
        for (const func of rowFuncs) {
          const value = func(runState, row);
          if (value !== null) {
            return value;
          }
        }
        return null;
      },
    };
  }
  return {
    kind: 'async',
    func: async (runState, row) => {
      for (const func of funcs) {
        const result: MysqlValue | Promise<MysqlValue> = func(runState, row);
        const value: MysqlValue =
          result instanceof Promise ? await result : result;
        if (value !== null) {
          return value;
        }
      }
      return null;
    },
  };
}

function compileConditionTruth(
  condExpr: unknown,
  state: CompileState
): (value: MysqlValue) => number | null {
  if (getExprMysqlType(condExpr, state).type !== 'JSON') {
    return convertTruthValue;
  }
  return (value) => {
    if (value === null) {
      return null;
    }
    const node = (value as SQLJson).node;
    if (typeof node === 'boolean') {
      return node ? 1 : 0;
    }
    const num =
      typeof node === 'number' || typeof node === 'string'
        ? convertNum(node)
        : 0;
    return num ? 1 : 0;
  };
}

function ifHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 3);
  const [condExpr, thenExpr, elseExpr] = expr.args.value;
  const to = getExprMysqlType(expr, state);
  const truth = compileConditionTruth(condExpr, state);
  const cond = getValueAsync(condExpr, state);
  if (cond.kind === 'static') {
    return compileArm(truth(cond.value) === 1 ? thenExpr : elseExpr, state, to);
  }
  const thenArm = compileArm(thenExpr, state, to);
  const elseArm = compileArm(elseExpr, state, to);
  if (
    cond.kind === 'row' &&
    thenArm.kind !== 'async' &&
    elseArm.kind !== 'async'
  ) {
    const condRow = cond.func;
    const thenRow: RowFunc =
      thenArm.kind === 'static' ? () => thenArm.value : thenArm.func;
    const elseRow: RowFunc =
      elseArm.kind === 'static' ? () => elseArm.value : elseArm.func;
    return {
      kind: 'row',
      func: (runState, row) =>
        truth(condRow(runState, row)) === 1
          ? thenRow(runState, row)
          : elseRow(runState, row),
    };
  }
  const condFunc = cond.func;
  const thenFunc =
    thenArm.kind === 'static' ? () => thenArm.value : thenArm.func;
  const elseFunc =
    elseArm.kind === 'static' ? () => elseArm.value : elseArm.func;
  return {
    kind: 'async',
    func: async (runState, row) =>
      truth(await condFunc(runState, row)) === 1
        ? thenFunc(runState, row)
        : elseFunc(runState, row),
  };
}

function ifnullHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2);
  const to = getExprMysqlType(expr, state);
  return firstNonNull(expr.args.value, state, to);
}

function coalesceHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 1, Infinity);
  const to = getExprMysqlType(expr, state);
  return firstNonNull(expr.args.value, state, to);
}

type WhenArg = Extract<Case['args'][number], { type: 'when' }>;
type ElseArg = Extract<Case['args'][number], { type: 'else' }>;
type Match = (
  operandValue: MysqlValue,
  state: EvaluationState,
  row: SourceRow
) => boolean | Promise<boolean>;

export function caseHandler(expr: Case, state: CompileState): GetValueResult {
  const to = getExprMysqlType(expr, state);
  const whenArgs = expr.args.filter(
    (arg): arg is WhenArg => arg.type === 'when'
  );
  const elseArg = expr.args.find((arg): arg is ElseArg => arg.type === 'else');
  const operandExpr: unknown = expr.expr;
  const operand =
    operandExpr === null ? null : getValueAsync(operandExpr, state);
  const operandInfo =
    operandExpr === null ? null : getExprMysqlType(operandExpr, state);
  const collation =
    operandExpr === null
      ? COLLATIONS.BINARY
      : getExprCollation(
          [
            operandExpr as ExprArgument,
            ...whenArgs.map((arg) => arg.cond as ExprArgument),
          ],
          state
        );
  const operandValue = operand?.kind === 'static' ? operand.value : null;
  const operandStatic = operand === null || operand.kind === 'static';

  const arms: { match: Match; result: RowFunc | AsyncFunc }[] = [];
  let isAsync = operand?.kind === 'async';
  let decided: GetValueResult | null = null;
  for (const whenArg of operand?.kind === 'static' && operandValue === null
    ? []
    : whenArgs) {
    let key: (value: MysqlValue) => MysqlValue;
    let compare: (a: MysqlValue, b: MysqlValue) => boolean;
    if (operandExpr === null) {
      key = compileConditionTruth(whenArg.cond, state);
      compare = (_a, b) => b === 1;
    } else {
      const whenInfo = getExprMysqlType(whenArg.cond, state);
      const numeric = [operandInfo, whenInfo].some((info) => {
        const family =
          info === null ? undefined : FAMILY_BY_MYSQL_TYPE[info.type];
        return family !== undefined && NUMERIC_FAMILIES.has(family);
      });
      const exact =
        operandInfo !== null &&
        isExactFamily(operandInfo) &&
        isExactFamily(whenInfo);
      if (exact) {
        const equals = compileEquals(operandExpr, whenArg.cond, state, false);
        key = (value) => value;
        compare = (a, b) => a !== null && b !== null && equals(a, b);
      } else if (numeric) {
        key = convertNum;
        compare = (a, b) => b !== null && a !== null && convertNum(a) === b;
      } else {
        key = (value) => (value === null ? null : String(value));
        compare = (a, b) =>
          b !== null &&
          a !== null &&
          stringCompare(String(a), b as string, collation) === 0;
      }
    }
    const test = getValueAsync(whenArg.cond, state);
    let match: Match;
    if (test.kind === 'static') {
      const testKey = key(test.value);
      if (testKey === null) {
        continue;
      }
      if (operandStatic) {
        if (compare(operandValue, testKey)) {
          decided = compileArm(whenArg.result, state, to);
          break;
        }
        continue;
      }
      match = (a) => compare(a, testKey);
    } else if (test.kind === 'row') {
      const { func } = test;
      match = (a, runState, row) => compare(a, key(func(runState, row)));
    } else {
      const { func } = test;
      isAsync = true;
      match = async (a, runState, row) =>
        compare(a, key(await func(runState, row)));
    }
    const result = compileArm(whenArg.result, state, to);
    isAsync ||= result.kind === 'async';
    arms.push({
      match,
      result: result.kind === 'static' ? () => result.value : result.func,
    });
  }
  const fallback: GetValueResult =
    decided ??
    (elseArg
      ? compileArm(elseArg.result, state, to)
      : { kind: 'static', value: null });
  if (arms.length === 0) {
    return fallback;
  }
  isAsync ||= fallback.kind === 'async';
  if (!isAsync && operand?.kind !== 'async' && fallback.kind !== 'async') {
    const readRow: RowFunc =
      operand === null || operand.kind === 'static'
        ? () => operandValue
        : operand.func;
    const fallbackRow: RowFunc =
      fallback.kind === 'static' ? () => fallback.value : fallback.func;
    const rowArms = arms as { match: Match; result: RowFunc }[];
    return {
      kind: 'row',
      func: (runState, row) => {
        const a = readRow(runState, row);
        for (const arm of rowArms) {
          if (arm.match(a, runState, row)) {
            return arm.result(runState, row);
          }
        }
        return fallbackRow(runState, row);
      },
    };
  }
  const readOperand: RowFunc | AsyncFunc =
    operand === null || operand.kind === 'static'
      ? () => operandValue
      : operand.func;
  const fallbackFunc: RowFunc | AsyncFunc =
    fallback.kind === 'static' ? () => fallback.value : fallback.func;
  return {
    kind: 'async',
    func: async (runState, row) => {
      const operandResult: MysqlValue | Promise<MysqlValue> = readOperand(
        runState,
        row
      );
      const a: MysqlValue =
        operandResult instanceof Promise ? await operandResult : operandResult;
      for (const arm of arms) {
        const matched = arm.match(a, runState, row);
        if (matched instanceof Promise ? await matched : matched) {
          return arm.result(runState, row);
        }
      }
      return fallbackFunc(runState, row);
    },
  };
}

interface SearchResults {
  leftNull: MysqlValue;
  found: (position: number) => MysqlValue;
  missing: MysqlValue;
  missingAfterNull: MysqlValue;
}

interface SearchItem {
  func: RowFunc | AsyncFunc;
  equals: (a: MysqlValue, b: MysqlValue) => boolean;
  position: number;
}

interface SearchCandidate {
  typeExpr: unknown;
  item: GetValueResult;
}

function compileSearch(
  leftExpr: unknown,
  candidates: SearchCandidate[],
  state: CompileState,
  numericAll: boolean,
  results: SearchResults
): GetValueResult {
  const left = getValueAsync(leftExpr, state);
  if (left.kind === 'static' && left.value === null) {
    return { kind: 'static', value: results.leftNull };
  }
  const items: SearchItem[] = [];
  let sawNull = false;
  let isAsync = left.kind === 'async';
  for (const [index, { typeExpr, item }] of candidates.entries()) {
    const equals = compileEquals(leftExpr, typeExpr, state, numericAll);
    const position = index + 1;
    if (item.kind !== 'static') {
      isAsync ||= item.kind === 'async';
      items.push({ func: item.func, equals, position });
      continue;
    }
    const { value } = item;
    if (value === null) {
      sawNull = true;
      continue;
    }
    if (left.kind === 'static') {
      if (!equals(left.value, value)) {
        continue;
      }
      if (items.length === 0) {
        return { kind: 'static', value: results.found(position) };
      }
      items.push({ func: () => value, equals, position });
      break;
    }
    items.push({ func: () => value, equals, position });
  }
  if (left.kind === 'static' && items.length === 0) {
    return {
      kind: 'static',
      value: sawNull ? results.missingAfterNull : results.missing,
    };
  }
  if (!isAsync && left.kind !== 'async') {
    const leftRow: RowFunc =
      left.kind === 'static' ? () => left.value : left.func;
    const rowItems = items as (Omit<SearchItem, 'func'> & { func: RowFunc })[];
    return {
      kind: 'row',
      func: (runState, row) => {
        const leftValue = leftRow(runState, row);
        if (leftValue === null) {
          return results.leftNull;
        }
        let sawRowNull = sawNull;
        for (const item of rowItems) {
          const value = item.func(runState, row);
          if (value === null) {
            sawRowNull = true;
          } else if (item.equals(leftValue, value)) {
            return results.found(item.position);
          }
        }
        return sawRowNull ? results.missingAfterNull : results.missing;
      },
    };
  }
  const leftFunc: RowFunc | AsyncFunc =
    left.kind === 'static' ? () => left.value : left.func;
  return {
    kind: 'async',
    func: async (runState, row) => {
      const leftResult: MysqlValue | Promise<MysqlValue> = leftFunc(
        runState,
        row
      );
      const leftValue: MysqlValue =
        leftResult instanceof Promise ? await leftResult : leftResult;
      if (leftValue === null) {
        return results.leftNull;
      }
      let sawRowNull = sawNull;
      for (const item of items) {
        const result: MysqlValue | Promise<MysqlValue> = item.func(
          runState,
          row
        );
        const value: MysqlValue =
          result instanceof Promise ? await result : result;
        if (value === null) {
          sawRowNull = true;
        } else if (item.equals(leftValue, value)) {
          return results.found(item.position);
        }
      }
      return sawRowNull ? results.missingAfterNull : results.missing;
    },
  };
}

function inHandler(
  expr: Binary,
  state: CompileState,
  negate: boolean
): GetValueResult {
  const list: unknown = expr.right;
  const listExprs: unknown[] =
    typeof list === 'object' &&
    list !== null &&
    'value' in list &&
    Array.isArray(list.value)
      ? list.value
      : [];
  const lookup = listExprs[0];
  if (
    isSelectSubquery(lookup) &&
    state.subqueryValues?.get(lookup)?.column?.length === 0
  ) {
    return { kind: 'static', value: negate ? 1 : 0 };
  }
  const candidates: SearchCandidate[] = isSelectSubquery(lookup)
    ? (state.subqueryValues?.get(lookup)?.column ?? []).map((value) => ({
        typeExpr: lookup,
        item: { kind: 'static', value },
      }))
    : listExprs.map((itemExpr) => ({
        typeExpr: itemExpr,
        item: getValueAsync(itemExpr, state),
      }));
  return compileSearch(expr.left, candidates, state, false, {
    leftNull: null,
    found: () => (negate ? 0 : 1),
    missing: negate ? 1 : 0,
    missingAfterNull: null,
  });
}

export function inOperator(expr: Binary, state: CompileState): GetValueResult {
  return inHandler(expr, state, false);
}

export function notInOperator(
  expr: Binary,
  state: CompileState
): GetValueResult {
  return inHandler(expr, state, true);
}

function fieldHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 2, Infinity);
  const [searchExpr, ...itemExprs] = expr.args.value;
  const infos = expr.args.value
    .map((arg) => getExprMysqlType(arg, state))
    .filter((info) => info.type !== 'NULL');
  const hasNumeric = infos.some((info) => {
    const family = FAMILY_BY_MYSQL_TYPE[info.type];
    return family !== undefined && NUMERIC_FAMILIES.has(family);
  });
  const numericAll = hasNumeric && !infos.every(isExactFamily);
  return compileSearch(
    searchExpr,
    itemExprs.map((itemExpr) => ({
      typeExpr: itemExpr,
      item: getValueAsync(itemExpr, state),
    })),
    state,
    numericAll,
    {
      leftNull: 0n,
      found: (position) => BigInt(position),
      missing: 0n,
      missingAfterNull: 0n,
    }
  );
}

function logicOperator(
  expr: Binary,
  state: CompileState,
  decisive: 0 | 1
): GetValueResult {
  function combine(left: number | null, right: number | null): number | null {
    if (right === decisive) {
      return decisive;
    }
    return left === null || right === null ? null : 1 - decisive;
  }
  const left = numericOperandValue(expr.left, state, 'DOUBLE');
  if (left.kind === 'static') {
    const leftTruth = convertTruthValue(left.value);
    if (leftTruth === decisive) {
      return { kind: 'static', value: decisive };
    }
    const right = getValueAsync(expr.right, state);
    if (right.kind === 'static') {
      return {
        kind: 'static',
        value: combine(leftTruth, convertTruthValue(right.value)),
      };
    }
    const { func } = right;
    if (right.kind === 'row') {
      const rowFunc = right.func;
      return {
        kind: 'row',
        func: (runState, row) =>
          combine(leftTruth, convertTruthValue(rowFunc(runState, row))),
      };
    }
    return {
      kind: 'async',
      func: async (runState, row) =>
        combine(leftTruth, convertTruthValue(await func(runState, row))),
    };
  }
  const right = getValueAsync(expr.right, state);
  const rightFunc: RowFunc | AsyncFunc =
    right.kind === 'static' ? () => right.value : right.func;
  const leftFunc = left.func;
  if (right.kind !== 'async') {
    const leftRow = left.func;
    const rightRow: RowFunc =
      right.kind === 'static' ? () => right.value : right.func;
    return {
      kind: 'row',
      func: (runState, row) => {
        const leftTruth = convertTruthValue(leftRow(runState, row));
        return leftTruth === decisive
          ? decisive
          : combine(leftTruth, convertTruthValue(rightRow(runState, row)));
      },
    };
  }
  return {
    kind: 'async',
    func: async (runState, row) => {
      const leftResult: MysqlValue | Promise<MysqlValue> = leftFunc(
        runState,
        row
      );
      const leftTruth = convertTruthValue(
        leftResult instanceof Promise ? await leftResult : leftResult
      );
      if (leftTruth === decisive) {
        return decisive;
      }
      const rightResult: MysqlValue | Promise<MysqlValue> = rightFunc(
        runState,
        row
      );
      return combine(
        leftTruth,
        convertTruthValue(
          rightResult instanceof Promise ? await rightResult : rightResult
        )
      );
    },
  };
}

export function andOperator(expr: Binary, state: CompileState): GetValueResult {
  return logicOperator(expr, state, 0);
}

export function orOperator(expr: Binary, state: CompileState): GetValueResult {
  return logicOperator(expr, state, 1);
}

function nullifHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2);
  const to = getExprMysqlType(expr, state);
  const [leftExpr, rightExpr] = expr.args.value;
  const equals = compileEquals(leftExpr, rightExpr, state, false);
  const left = getValueAsync(leftExpr, state);
  const right = getValueAsync(rightExpr, state);
  const from = getExprMysqlType(leftExpr, state);
  function pick(leftValue: MysqlValue, rightValue: MysqlValue): MysqlValue {
    return leftValue === null ||
      (rightValue !== null && equals(leftValue, rightValue))
      ? null
      : leftValue;
  }
  const leftFunc: RowFunc | AsyncFunc =
    left.kind === 'static' ? () => left.value : left.func;
  const rightFunc: RowFunc | AsyncFunc =
    right.kind === 'static' ? () => right.value : right.func;
  if (left.kind === 'static' && right.kind === 'static') {
    return coerceResult(
      { kind: 'static', value: pick(left.value, right.value) },
      from,
      to,
      state.session.timeZone
    );
  }
  if (left.kind !== 'async' && right.kind !== 'async') {
    const leftRow: RowFunc =
      left.kind === 'static' ? () => left.value : left.func;
    const rightRow: RowFunc =
      right.kind === 'static' ? () => right.value : right.func;
    return coerceResult(
      {
        kind: 'row',
        func: (runState, row) =>
          pick(leftRow(runState, row), rightRow(runState, row)),
      },
      from,
      to,
      state.session.timeZone
    );
  }
  return coerceResult(
    {
      kind: 'async',
      func: async (runState, row) => {
        const leftResult: MysqlValue | Promise<MysqlValue> = leftFunc(
          runState,
          row
        );
        const leftValue: MysqlValue =
          leftResult instanceof Promise ? await leftResult : leftResult;
        const rightResult: MysqlValue | Promise<MysqlValue> = rightFunc(
          runState,
          row
        );
        return pick(
          leftValue,
          rightResult instanceof Promise ? await rightResult : rightResult
        );
      },
    },
    from,
    to,
    state.session.timeZone
  );
}

function eltHandler(expr: FunctionExpr, state: CompileState): GetValueResult {
  assertArgCount(expr, 2, Infinity);
  const to = getExprMysqlType(expr, state);
  const [indexExpr, ...armExprs] = expr.args.value;
  const index = getValueAsync(indexExpr, state);
  if (index.kind === 'static') {
    const position = convertNum(index.value);
    const selected =
      position === null ? undefined : armExprs[Math.round(position) - 1];
    return selected === undefined
      ? { kind: 'static', value: null }
      : compileArm(selected, state, to);
  }
  const arms = armExprs.map((armExpr) => compileArm(armExpr, state, to));
  if (
    index.kind === 'row' &&
    arms.every((arm): arm is SyncGetValueResult => arm.kind !== 'async')
  ) {
    const indexRow = index.func;
    const rowFuncs: RowFunc[] = arms.map((arm) =>
      arm.kind === 'static' ? () => arm.value : arm.func
    );
    return {
      kind: 'row',
      func: (runState, row) => {
        const position = convertNum(indexRow(runState, row));
        const arm =
          position === null ? undefined : rowFuncs[Math.round(position) - 1];
        return arm === undefined ? null : arm(runState, row);
      },
    };
  }
  const armFuncs: (RowFunc | AsyncFunc)[] = arms.map((arm) =>
    arm.kind === 'static' ? () => arm.value : arm.func
  );
  const indexFunc = index.func;
  return {
    kind: 'async',
    func: async (runState, row) => {
      const position = convertNum(await indexFunc(runState, row));
      const arm =
        position === null ? undefined : armFuncs[Math.round(position) - 1];
      if (arm === undefined) {
        return null;
      }
      const result: MysqlValue | Promise<MysqlValue> = arm(runState, row);
      const value: MysqlValue =
        result instanceof Promise ? await result : result;
      return value;
    },
  };
}

function intervalIndex(search: MysqlValue, thresholds: MysqlValue[]): bigint {
  const num = convertNum(search);
  if (num === null) {
    return -1n;
  }
  let count = 0n;
  for (const threshold of thresholds) {
    const limit = convertNum(threshold);
    if (limit !== null && limit <= num) {
      count += 1n;
    }
  }
  return count;
}

function intervalHandler(
  expr: FunctionExpr,
  state: CompileState
): GetValueResult {
  assertArgCount(expr, 2, Infinity);
  const [searchExpr, ...thresholdExprs] = expr.args.value;
  const search = getValue(searchExpr, state);
  const thresholds = thresholdExprs.map((arg) => getValue(arg, state));
  const staticThresholds: MysqlValue[] = [];
  for (const arm of thresholds) {
    if (arm.kind !== 'static') {
      break;
    }
    staticThresholds.push(arm.value);
  }
  if (
    search.kind === 'static' &&
    staticThresholds.length === thresholds.length
  ) {
    return {
      kind: 'static',
      value: intervalIndex(search.value, staticThresholds),
    };
  }
  const searchFunc: RowFunc =
    search.kind === 'static' ? () => search.value : search.func;
  const thresholdFuncs: RowFunc[] = thresholds.map((arm) =>
    arm.kind === 'static' ? () => arm.value : arm.func
  );
  return {
    kind: 'row',
    func: (runState, row) =>
      intervalIndex(
        searchFunc(runState, row),
        thresholdFuncs.map((func) => func(runState, row))
      ),
  };
}

export const CompareFunctions: Record<string, FunctionHandler> = {
  if: ifHandler,
  ifnull: ifnullHandler,
  coalesce: coalesceHandler,
  nullif: nullifHandler,
  elt: eltHandler,
  field: fieldHandler,
  interval: intervalHandler,
};
